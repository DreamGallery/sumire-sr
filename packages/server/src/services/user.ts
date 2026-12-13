import { register } from './handlers.ts';
import { eq, sql } from 'drizzle-orm';
import { players } from '../db/schema.ts';
import { getManagerLevel } from '../master/index.ts';
import { isGuestAuth } from '../auth/authenticate.ts';
import { getCorpusResponse, getFreshCapture } from './replay/corpus.ts';
import { decodeMessage, msgRegistry, Reader } from '@sumire-sr/protocol/runtime/proto.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { db } from '../db/client.ts';
import {
  balanceMatches,
  findPlayerByAccountId,
  isFreshPlayer,
  loadOrSeed,
  putElements,
  listElements,
  putSingleton,
  getSingleton,
  readPlayerBalance,
  replaceElements,
} from './playerState.ts';
import { resolveIdolSlot } from './home.ts';
import { unlockCardStories } from './cardStories.ts';
import { syncCardRelease } from './cardRelease.ts';
import { missingCardCosmetics } from './cardCosmetics.ts';
import { applyGrants } from '../master/reward.ts';
import { isSandbox } from '../profile.ts';
import { SANDBOX_DIVISION_ID } from '../profiles/sandbox/division.ts';
import { withPlayerTx } from '../db/tx.ts';
import { reconcileNarrative } from './narrative.ts';
import { applyRaceStoryOverride } from './race/storyOverride.ts';
import { BOND_POINTS, companyForResponse } from './companyRanking.ts';
import { managerLevel, unlockManagerLevelPhotoAbilities } from './photoGen.ts';
import { ensureDefaultFavoriteCharacters } from './profileDefaults.ts';

const RESPONSE_MSG = 'Solis.Common.Proto.Api.UserGetResponse';
const UPDATED_DATA_MSG = 'Solis.Common.Proto.Api.UpdatedData';
const USER_PUBLIC_MSG = 'Solis.Common.Proto.Transaction.UserPublic';
const USER_AREA_MSG = 'Solis.Common.Proto.Transaction.UserArea';
const FRESH_USER_GET = '00005.resp-plain.User:Get.bin';

/**
 * Areas force-marked as cleared so the 交流 / CompanyEnjoy feature (gated by
 * FunctionLock `cd-function_lock-company` -> ClearArea) stays unlocked even
 * after the player_entities store is reseeded.
 */
const FORCE_CLEARED_AREAS: string[] = ['area-main-013'];

const POINT_GOLD = 1;
const POINT_STAMINA = 4;

/**
 * User:Get backed by Postgres for the authenticated account. Identity and
 * scalar stats come from the player row; the whole remaining surface (every
 * collection and singleton message) is lazily seeded from the captured corpus
 * template on first read, then served from (and owned by) the generic
 * player_entities store so it can diverge per account once mutations land.
 */
register('User:Get', async (ctx) => {
  // Guest session (invite/closed mode): there is no account behind the token,
  // so answer with an empty response and never touch the database.
  if (isGuestAuth(ctx.auth)) {
    ctx.fastifyReq.log.info('user get (guest, blank response)');
    return {};
  }
  const accountId = ctx.auth.ok ? ctx.auth.claims?.sub : undefined;
  const pl = await findPlayerByAccountId(accountId);
  const fresh = pl ? isFreshPlayer(pl) : false;

  const template = fresh ? getFreshCapture(FRESH_USER_GET) : getCorpusResponse(ctx.name);
  if (!template) {
    throw new Error(fresh ? 'fresh capture has no User:Get template' : 'corpus has no User:Get template');
  }
  const shape = msgRegistry.get(RESPONSE_MSG);
  if (!shape) throw new Error(`no schema for ${RESPONSE_MSG}`);
  const out = decodeMessage(shape, new Reader(Uint8Array.from(template)));

  if (!accountId || !pl) return out;

  const publicUserId =
    (pl.data as { publicUserId?: string } | null)?.publicUserId ?? ctx.auth.claims?.seedId ?? pl.id;

  out.UserPublic = {
    __msg: USER_PUBLIC_MSG,
    ServerUserId: pl.id,
    PublicUserId: publicUserId,
  } as Decoded;

  const { collections, singletons, seeded, served } = await loadOrSeed(pl.id, out);

  // Older sandbox seeds assigned max level with zero cumulative exp and
  // no division. Repair both before Home:Login or a Live reads the profile.
  if (isSandbox() && singletons.User) {
    const minimum = (await getManagerLevel(pl.level))?.RequiredExp ?? 0;
    const missingExp = pl.exp < minimum || Number(singletons.User.ManagerExp ?? 0) < minimum;
    const missingDivision = SANDBOX_DIVISION_ID && (!singletons.User.DivisionId || !singletons.User.FirstDivisionId);
    if (missingExp || missingDivision) {
      singletons.User = await withPlayerTx(pl.id, async (tx) => {
        const user = await getSingleton(pl.id, 'User', tx);
        if (!user) return singletons.User;
        if (missingExp) {
          const [progress] = await tx.update(players).set({ exp: sql`greatest(${players.exp}, ${minimum})` })
            .where(eq(players.id, pl.id)).returning({ exp: players.exp, level: players.level });
          pl.exp = user.ManagerExp = progress.exp;
          pl.level = user.ManagerLevel = progress.level;
        }
        if (missingDivision) {
          user.DivisionId ||= SANDBOX_DIVISION_ID;
          user.FirstDivisionId ||= user.DivisionId;
        }
        await putSingleton(pl.id, 'User', user, tx);
        return user;
      });
    }
  }

  // The race board soft-locks when the profile has no favourite idol. Seed
  // three random main idols from the owned roster before the response is
  // assembled, so the very first User:Get already carries them. A failure here
  // must never fail User:Get.
  try {
    const seededFavorites = await withPlayerTx(pl.id, (tx) =>
      ensureDefaultFavoriteCharacters(pl.id, tx),
    );
    if (seededFavorites) {
      singletons.Profile = (await getSingleton(pl.id, 'Profile')) ?? singletons.Profile;
    }
  } catch (err) {
    ctx.fastifyReq.log.error({ err }, 'user get: default favourite characters failed');
  }

  for (const [field, val] of Object.entries(collections)) out[field] = val;
  for (const [field, val] of Object.entries(singletons)) out[field] = val;

  // Official profile only: reconcile progress-driven idol message/call unlocks
  // and re-read the narrative collections the reconciler may have written.
  if (!isSandbox()) {
    await withPlayerTx(pl.id, async (tx) => {
      await reconcileNarrative(pl.id, Date.now(), { __msg: UPDATED_DATA_MSG } as Decoded, 'all', '', tx);
      out.Messages = (await listElements(pl.id, 'Messages', tx)) as unknown as Decoded;
      out.MessageSchedules = (await listElements(pl.id, 'MessageSchedules', tx)) as unknown as Decoded;
      out.Telephones = (await listElements(pl.id, 'Telephones', tx)) as unknown as Decoded;
    });
  }

  // Slot 4 (Idol) must always be present: the client fills Satomi's side spot
  // from it and hangs on the lobby load when it is missing. Master data no
  // longer pins a character, so derive the row from the placed idols and own
  // roster. Persist it when the stored row is absent or no longer valid so the
  // random pick stays stable across logins.
  const storedPositions = (collections.HomePositions as Decoded[] | undefined) ?? [];
  const ownedCharacterIds = ((collections.Characters as Decoded[] | undefined) ?? [])
    .map((c) => String(c.CharacterId ?? ''))
    .filter(Boolean);
  const idolSlot = resolveIdolSlot(storedPositions, ownedCharacterIds);
  const storedIdols = storedPositions.filter((p) => Number(p.HomePositionType ?? 0) === 4);
  const servedPositions = [
    ...storedPositions.filter((p) => Number(p.HomePositionType ?? 0) !== 4),
    idolSlot,
  ];
  out.HomePositions = servedPositions;
  if (storedIdols.length !== 1 || String(storedIdols[0].CharacterId ?? '') !== String(idolSlot.CharacterId)) {
    await replaceElements(pl.id, 'HomePositions', servedPositions, db);
  }
  // Solis unlocks level-80 dedicated photo abilities before serving photos,
  // catching up anything the manager-level-up path missed.
  await withPlayerTx(pl.id, async (tx) => {
    if ((await unlockManagerLevelPhotoAbilities(pl.id, await managerLevel(pl.id, tx), tx)).length) {
      out.Photos = (await listElements(pl.id, 'Photos', tx)) as unknown as Decoded;
    }
  });


  // These overrides exist to keep the captured veteran account playable. Fresh
  // accounts own their persisted state, so none of them apply.
  if (!fresh) {
    // Durable feature unlock: ensure prerequisite areas are always present/cleared.
    const areas = (collections.Areas as Decoded[] | undefined) ?? [];
    for (const areaId of FORCE_CLEARED_AREAS) {
      if (areas.some((a) => String(a.AreaId) === areaId)) continue;
      const row = { __msg: USER_AREA_MSG, AreaId: areaId, ClearQuestCount: 9999 } as Decoded;
      areas.push(row);
      await putElements(pl.id, 'Areas', [row]);
    }
    out.Areas = areas;

    // Durable bond progress: push every idol's CompanyEnjoyPoint high enough to
    // unlock all master bond levels (交流Lv) and their gated 思い出 pages.
    const chars = (collections.Characters as Decoded[] | undefined) ?? [];
    for (const c of chars) {
      if (Number(c.CompanyEnjoyPoint ?? 0) >= BOND_POINTS) continue;
      c.CompanyEnjoyPoint = BOND_POINTS;
      await putElements(pl.id, 'Characters', [c]);
    }
    out.Characters = chars;

    // Reconcile card-story unlocks: cards granted before the feature (or on a
    // reseeded account) may own episodes that never made it into the Stories
    // collection. Emit the missing Unread entries so the client lists them; never
    // downgrades an existing Read entry.
    const ownedCards = (collections.Cards as Decoded[] | undefined) ?? [];
    const storyWrites: Decoded[] = [];
    for (const c of ownedCards) {
      const cardId = String(c.CardId ?? '');
      if (!cardId) continue;
      const written = await unlockCardStories(pl.id, cardId, Number(c.Level ?? 1), db);
      storyWrites.push(...written);
    }
    if (storyWrites.length > 0) {
      const allStories = await listElements(pl.id, 'Stories');
      out.Stories = allStories;
    }

    // Reconcile card skill/ability unlocks: cards stored before the level/evolution
    // release model existed carry every skill id unconditionally (so a Lv1 card
    // wrongly showed Skill#3) or miss ability ids. Re-derive the gated ids from
    // master + the card's current level/evolution and persist any that changed.
    let releaseChanged = false;
    for (const c of ownedCards) {
      if (await syncCardRelease(c)) {
        await putElements(pl.id, 'Cards', [c]);
        releaseChanged = true;
      }
    }
    if (releaseChanged) out.Cards = ownedCards;

    // Reconcile card-tied cosmetics: cards acquired before the cosmetic grant
    // existed (or imported from the corpus template) may lack their outfit and
    // hairstyles. Grant the missing ones so the wardrobe shows them.
    const missingCosmetics = await missingCardCosmetics(pl.id, db);
    if (missingCosmetics.length > 0) {
      await applyGrants(pl.id, missingCosmetics, db);
      out.Costumes = await listElements(pl.id, 'Costumes');
      out.Hairs = await listElements(pl.id, 'Hairs');
    }

    // Player-row scalars stay authoritative over the stored blobs.
    if (out.User) {
      out.User.Name = pl.name;
      out.User.ManagerLevel = pl.level;
      out.User.ManagerExp = pl.exp;
    }
    if (out.Balance) {
      out.Balance.FreeBalance = pl.freeJewel;
      out.Balance.PaidBalance = Number(pl.paidJewel ?? 0);
    }

    if (Array.isArray(out.Points)) {
      for (const p of out.Points as Decoded[]) {
        if (p.PointType === POINT_GOLD) p.Amount = pl.gold;
        else if (p.PointType === POINT_STAMINA) p.Amount = pl.stamina;
      }
    }
  }

  // The `players` columns are the single source of truth for stone balances.
  // A fresh account's stored Balance entity can lag behind them (gacha draws and
  // other spends move only the columns), so serve — and heal the store to — the
  // columns values instead of the persisted slice.
  if (fresh) {
    const balance = await readPlayerBalance(pl.id);
    const stored = out.Balance as Decoded | undefined;
    if (!balanceMatches(stored, balance)) {
      out.Balance = stored
        ? ({ ...stored, FreeBalance: balance.FreeBalance, PaidBalance: balance.PaidBalance } as Decoded)
        : balance;
      await putSingleton(pl.id, 'Balance', out.Balance as Decoded);
    }
  }

  ctx.fastifyReq.log.info(
    {
      accountId,
      serverUserId: pl.id,
      publicUserId,
      seed: fresh ? 'fresh' : 'corpus',
      fieldsSeeded: seeded,
      fieldsServed: served,
    },
    'user get (db-backed full state)',
  );
  out.Company = companyForResponse(out.Company, fresh);
  if (isSandbox()) {
    // Mission:List supplies the current catalog. Avoid stale badges from the login template.
    out.Missions = [];
    // Every story episode is open to Story Photos; no Shoot Unlock Ticket needed.
    const stories = (out.Stories as Decoded[] | undefined) ?? [];
    const changedStories = stories.filter((s) => !s.IsUseActivatePhotoShootingStoryTicket);
    for (const s of changedStories) s.IsUseActivatePhotoShootingStoryTicket = true;
    if (changedStories.length > 0) await putElements(pl.id, 'Stories', changedStories);
    out.Stories = stories;
  }
  // Race re-runs: an event-story episode read in an earlier run is served as
  // Unread until it is read in the current run. Only the response changes; the
  // stored rows keep their real StatusType.
  if (Array.isArray(out.Stories)) {
    out.Stories = await applyRaceStoryOverride(pl.id, out.Stories as Decoded[]);
  }
  return out;
});
