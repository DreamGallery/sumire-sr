// Marathon raid (協力ライブ) DB handler tests against dev Postgres.
//
//   npm run test:raid
//
// Seeds throwaway accounts/players, publishes `mini-marathon-raid-23-1226` into
// an in-memory event registry covering `Date.now()`, and drives the registered
// `Marathon:*` raid handlers through `getHandler` with real live simulations.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import '@sumire-sr/protocol/gen/registry.ts';
import { client, db } from '../../db/client.ts';
import { accounts, marathonRaids, players } from '../../db/schema.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { getCharacter, getCostume, listCards } from '../../master/index.ts';
import { deleteTestPlayers, isDatabaseUnreachable } from '../../testing/deleteTestPlayers.ts';
import { getCurrency } from '../currency.ts';
import { AppRpcError, ERROR_CODE } from '../errors.ts';
import {
  initEventRegistry,
  resetEventRegistryForTests,
} from '../events/registry.ts';
import { memoryEventStore } from '../events/store.ts';
import { getHandler, type RpcContext } from '../handlers.ts';
import { getItemAmount, grantCard, grantItem } from '../inventory.ts';
import { marathonConfig } from './catalog.ts';
import { RAID_STAMINA_DEFAULTS, resolveRaidMarathonItemIds } from './eventInfo.ts';
import { PROGRESS_TYPE } from './raidStore.ts';
import { loadMarathonState, saveMarathonState } from './state.ts';
import { marathonPlugin } from './plugin.ts';
import './index.ts';
import './raid.ts';

const MARATHON_ID = 'mini-marathon-raid-23-1226';
const GATE_QUEST_ID = 'mini-marathon-raid-23-1226-quest-4';
const LADDER_PT_ITEM = 'item-ladder_pt_23-1226-raid';
const RAID_STAMINA_ITEM = 'item-mini-marathon-raid_raid-stamina_recovery-23-1226';

let available = false;
const created: { accountId: string; playerId: string }[] = [];
let deckCards: string[] | null = null;

function n(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function s(value: unknown): string {
  return value == null ? '' : String(value);
}

function ready(t: TestContext): boolean {
  if (available) return true;
  t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
  return false;
}

before(async () => {
  try {
    await db.execute(sql`select 1`);
  } catch {
    return;
  }
  const draft = await marathonPlugin.importFromMaster(MARATHON_ID);
  const { imported } = await initEventRegistry({
    store: memoryEventStore(),
    drafts: [
      {
        kind: 'marathon',
        draft: {
          ...draft,
          schedule: {
            startsAt: '2026-01-01T00:00:00Z',
            endsAt: '2027-01-01T00:00:00Z',
            exchangeEndsAt: '2027-01-02T00:00:00Z',
          },
        },
      },
    ],
  });
  available = imported.includes(MARATHON_ID) && marathonConfig(MARATHON_ID) !== undefined;
});

after(async () => {
  try {
    await deleteTestPlayers(
      created.map((entry) => entry.playerId),
      created.map((entry) => entry.accountId),
    );
  } catch (error) {
    if (!isDatabaseUnreachable(error)) throw error;
  }
  resetEventRegistryForTests();
  await client.end({ timeout: 5 });
});

async function newPlayer(label: string): Promise<{ accountId: string; playerId: string }> {
  const suffix = randomUUID();
  const accountId = `test-raid-${suffix}`;
  const playerId = `test-raid-player-${suffix}`;
  await db
    .insert(accounts)
    .values({ id: accountId, displayName: `raid ${suffix.slice(0, 8)}` })
    .onConflictDoNothing();
  await db
    .insert(players)
    .values({ id: playerId, accountId, name: `raid-${label}-${suffix.slice(0, 8)}` })
    .onConflictDoNothing();
  const entry = { accountId, playerId };
  created.push(entry);
  return entry;
}

function rpcContext(accountId: string, request: Decoded): RpcContext {
  return {
    name: 'test',
    service: 'Marathon',
    method: 'test',
    requestShape: '',
    responseShape: '',
    request,
    requestBytes: Buffer.alloc(0),
    fastifyReq: { log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } },
    auth: {
      ok: true,
      claims: { sub: accountId, iat: 0, exp: 0, iss: 'test', aud: 'test' },
    },
  } as unknown as RpcContext;
}

async function call(
  name: string,
  accountId: string,
  request: Decoded,
): Promise<Record<string, unknown>> {
  const handler = getHandler(name);
  return (await handler(rpcContext(accountId, request))) as Record<string, unknown>;
}

async function pickDeckCards(): Promise<string[]> {
  if (deckCards) return deckCards;
  const picked: string[] = [];
  const seenCharacters = new Set<string>();
  for (const row of (await listCards()) as unknown as Decoded[]) {
    const cardId = s(row.Id);
    const characterId = s(row.CharacterId);
    if (cardId === '' || characterId === '' || seenCharacters.has(characterId)) continue;
    const character = (await getCharacter(characterId)) as unknown as Decoded | null;
    if (!character) continue;
    const costumeId = s(character.DefaultLiveCostumeId) || s(character.DefaultCostumeId);
    if (costumeId === '') continue;
    const costume = (await getCostume(costumeId)) as unknown as Decoded | null;
    if (!costume || s(costume.CharacterId) !== characterId) continue;
    if (s(costume.CostumeTypeId).startsWith('sd-')) continue;
    seenCharacters.add(characterId);
    picked.push(cardId);
    if (picked.length === 5) break;
  }
  assert.equal(picked.length, 5, 'master data must provide five playable deck cards');
  deckCards = picked;
  return picked;
}

/** Seed cards at `power`, save deck 1 via `Marathon:SaveRaidDeck`, and unlock No.4 Lv1. */
async function setupRaidPlayer(
  accountId: string,
  playerId: string,
  power: number,
  name: string,
): Promise<void> {
  const cards = await pickDeckCards();
  for (const cardId of cards) {
    await grantCard(playerId, {
      CardId: cardId,
      Level: 80,
      Rarity: 5,
      Vocal: power,
      Dance: power,
      Visual: power,
      Stamina: 2_000_000,
      Mental: 100,
      Technique: 100,
    } as Decoded);
  }
  await call('Marathon:SaveRaidDeck', accountId, {
    MarathonId: MARATHON_ID,
    Number: 1,
    Name: name,
    DifficultyNumber: 1,
    UserDeckPositions: cards.map((cardId, i) => ({ Position: i + 1, CardId: cardId })),
  } as Decoded);

  const cfg = marathonConfig(MARATHON_ID)!;
  const now = Date.now();
  const state = await loadMarathonState(playerId, cfg, now);
  state.quests[GATE_QUEST_ID] = {
    last: 1,
    diffs: { '1': { cleared: true, highestScore: 100_000, rankType: 1, plus: 0 } },
  };
  await saveMarathonState(playerId, MARATHON_ID, state);
}

test('two-player shared raid: StartRaid -> JoinRaid to 0 HP -> idempotent FinishRaid -> History', async (t) => {
  if (!ready(t)) return;
  const host = await newPlayer('host');
  const joiner = await newPlayer('joiner');
  await setupRaidPlayer(host.accountId, host.playerId, 1_500, 'HostDeck');
  await setupRaidPlayer(joiner.accountId, joiner.playerId, 500_000, 'JoinerDeck');

  const startRes = await call('Marathon:StartRaid', host.accountId, {
    MarathonId: MARATHON_ID,
    DifficultyNumber: 1,
    DeckNumber: 1,
    IsSkip: true,
  } as Decoded);
  const startRaidResult = startRes.RaidResult as Decoded;
  assert.ok(startRes.Result, 'StartRaid returns LiveResult');
  assert.equal(startRaidResult.IsClear, false, 'modest deck must not one-shot Diff 1');
  assert.ok(n(startRaidResult.Score) > 0, 'host dealt positive score');
  assert.equal(n(startRes.BeforeScore), 0);
  const hostRewards = (startRes.HostRewards as Decoded[]) ?? [];
  assert.ok(hostRewards.length > 0, 'HostRewards are granted');
  const hostLadderAfterStart = await getItemAmount(host.playerId, LADDER_PT_ITEM);
  assert.ok(hostLadderAfterStart > 0, 'host received ladder points on StartRaid');

  const hostTopAfterStart = await call('Marathon:Top', host.accountId, {
    MarathonId: MARATHON_ID,
  } as Decoded);
  const hostUserInfo = hostTopAfterStart.UserMarathonInfo as Decoded;
  assert.equal(
    n(hostUserInfo.CurrentRaidStamina),
    RAID_STAMINA_DEFAULTS.maxStamina - 50,
    'StartRaid spent Diff 1 stamina (50)',
  );

  // Joiner sees the open raid in JoinableQuests, checks progress, inspects deck & ranking.
  const joinerListBefore = await call('Marathon:ListRaid', joiner.accountId, {
    MarathonId: MARATHON_ID,
  } as Decoded);
  const joinables = (joinerListBefore.JoinableQuests as Decoded[]) ?? [];
  assert.ok(joinables.length >= 1, 'joiner sees open raid');
  const progressRow = joinables[0];
  const raidId = s(progressRow.RaidId);
  assert.ok(raidId !== '');
  assert.equal(n(progressRow.ProgressType), PROGRESS_TYPE.Joinable);
  assert.ok(s((progressRow.HostUser as Decoded)?.Name) !== '');

  const checkBefore = await call('Marathon:CheckRaidProgress', joiner.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
  } as Decoded);
  assert.equal(checkBefore.Finished, false);

  const deckWithRaid = await call('Marathon:ListRaidDeck', joiner.accountId, {
    MarathonId: MARATHON_ID,
    DifficultyNumber: 1,
    RaidId: raidId,
  } as Decoded);
  assert.ok(((deckWithRaid.DeckInfos as Decoded[]) ?? []).length >= 1);
  assert.equal(((deckWithRaid.RankedUsers as Decoded[]) ?? []).length, 1);

  const rankBefore = await call('Marathon:ListRaidRanking', joiner.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
  } as Decoded);
  assert.equal(((rankBefore.RankedUsers as Decoded[]) ?? []).length, 1);
  assert.equal(n(rankBefore.SelfScore), 0);

  // Joiner hits until the raid reaches 0 HP (TotalScore >= ClearScore).
  let joinRes: Record<string, unknown> | undefined;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // Ensure stamina before subsequent hits if multiple hits are required.
    if (attempt > 0) {
      const cfg = marathonConfig(MARATHON_ID)!;
      const st = await loadMarathonState(joiner.playerId, cfg, Date.now());
      st.raidStamina = RAID_STAMINA_DEFAULTS.maxStamina;
      await saveMarathonState(joiner.playerId, MARATHON_ID, st);
    }
    joinRes = await call('Marathon:JoinRaid', joiner.accountId, {
      MarathonId: MARATHON_ID,
      RaidId: raidId,
      DeckNumber: 1,
      IsSkip: true,
      DifficultyNumber: 1,
    } as Decoded);
    assert.equal(
      joinRes.Finished,
      false,
      'JoinRaid MUST return Finished=false on a successful hit (even killing blow)',
    );
    if ((joinRes.RaidResult as Decoded)?.IsClear === true) break;
  }
  assert.ok(joinRes);
  const joinRaidResult = joinRes.RaidResult as Decoded;
  assert.equal(joinRaidResult.IsClear, true, 'joiner cleared the raid');
  assert.ok(((joinRes.JoinRewards as Decoded[]) ?? []).length > 0);
  assert.ok(((joinRaidResult.ClearRewards as Decoded[]) ?? []).length > 0);

  const joinerLadderAfterKill = await getItemAmount(joiner.playerId, LADDER_PT_ITEM);
  const joinerGoldAfterKill = await getCurrency(joiner.playerId, 'gold');
  assert.ok(joinerLadderAfterKill > 0);
  assert.ok(joinerGoldAfterKill > 0);

  // Host sees raid in FinishedQuests, calls CheckRaidProgress and FinishRaid.
  const hostListAfter = await call('Marathon:ListRaid', host.accountId, {
    MarathonId: MARATHON_ID,
  } as Decoded);
  const finishedQuests = (hostListAfter.FinishedQuests as Decoded[]) ?? [];
  const hostFinishedRow = finishedQuests.find((q) => s(q.RaidId) === raidId);
  assert.ok(hostFinishedRow, 'host sees cleared unclaimed raid in FinishedQuests');
  assert.equal(n(hostFinishedRow.ProgressType), PROGRESS_TYPE.Finished);

  const checkAfter = await call('Marathon:CheckRaidProgress', host.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
  } as Decoded);
  assert.equal(checkAfter.Finished, true);

  const hostFinish1 = await call('Marathon:FinishRaid', host.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
  } as Decoded);
  const hostFinish1Result = hostFinish1.RaidResult as Decoded;
  assert.equal(hostFinish1Result.IsClear, true);
  assert.ok(((hostFinish1Result.ClearRewards as Decoded[]) ?? []).length > 0);

  const hostLadderAfterFinish1 = await getItemAmount(host.playerId, LADDER_PT_ITEM);
  const hostGoldAfterFinish1 = await getCurrency(host.playerId, 'gold');
  assert.ok(hostLadderAfterFinish1 > hostLadderAfterStart, 'host received clear ladder pts');
  assert.ok(hostGoldAfterFinish1 > 0, 'host received clear gold');

  // Idempotency: repeat FinishRaid for both Host and Joiner — neither is paid twice!
  const hostFinish2 = await call('Marathon:FinishRaid', host.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
  } as Decoded);
  const joinerFinishRetry = await call('Marathon:FinishRaid', joiner.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
  } as Decoded);
  assert.equal(await getItemAmount(host.playerId, LADDER_PT_ITEM), hostLadderAfterFinish1);
  assert.equal(await getCurrency(host.playerId, 'gold'), hostGoldAfterFinish1);
  assert.equal(await getItemAmount(joiner.playerId, LADDER_PT_ITEM), joinerLadderAfterKill);
  assert.equal(await getCurrency(joiner.playerId, 'gold'), joinerGoldAfterKill);
  assert.ok(((hostFinish2.RaidResult as Decoded).ClearRewards as Decoded[]).length > 0);
  assert.ok(((joinerFinishRetry.RaidResult as Decoded).ClearRewards as Decoded[]).length > 0);

  // History and Detail for both players.
  for (const acc of [host.accountId, joiner.accountId]) {
    const hist = await call('Marathon:ListRaidHistory', acc, { MarathonId: MARATHON_ID } as Decoded);
    const histRows = (hist.Quests as Decoded[]) ?? [];
    const entry = histRows.find((q) => s(q.RaidId) === raidId);
    assert.ok(entry, 'player sees settled raid in history');
    assert.equal(n(entry.ProgressType), PROGRESS_TYPE.History);

    const detail = await call('Marathon:GetRaidHistoryDetail', acc, {
      MarathonId: MARATHON_ID,
      RaidId: raidId,
    } as Decoded);
    const detailResult = detail.RaidResult as Decoded;
    assert.equal(detailResult.IsClear, true);
    assert.equal(((detailResult.RankedUsers as Decoded[]) ?? []).length, 2);
  }

  // Subsequent JoinRaid on already-finished raid returns Finished=true without spending stamina.
  const cfg = marathonConfig(MARATHON_ID)!;
  const hostStaminaBeforeLateJoin = (await loadMarathonState(host.playerId, cfg, Date.now())).raidStamina;
  const lateJoin = await call('Marathon:JoinRaid', host.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
    DeckNumber: 1,
    IsSkip: true,
    DifficultyNumber: 1,
  } as Decoded);
  assert.equal(lateJoin.Finished, true);
  assert.equal(
    (await loadMarathonState(host.playerId, cfg, Date.now())).raidStamina,
    hostStaminaBeforeLateJoin,
    'late JoinRaid on finished raid must not spend stamina',
  );
});

test('solo raid, stamina recovery item, and Marathon:Top raid fields', async (t) => {
  if (!ready(t)) return;
  const solo = await newPlayer('solo');
  await setupRaidPlayer(solo.accountId, solo.playerId, 1_500, 'SoloDeck');

  const top = await call('Marathon:Top', solo.accountId, { MarathonId: MARATHON_ID } as Decoded);
  const marathonInfo = top.MarathonInfo as Decoded;
  const userInfo = top.UserMarathonInfo as Decoded;
  assert.ok(marathonInfo.LadderInfo, 'LadderInfo must be populated');
  assert.equal((marathonInfo.RaidQuest as Decoded).Unlocked, true);
  assert.equal(userInfo.IsRaidHostEnable, true);
  assert.equal(n(userInfo.CurrentRaidStamina), RAID_STAMINA_DEFAULTS.maxStamina);

  // Start solo raid, then hit it again as host until cleared.
  const startRes = await call('Marathon:StartRaid', solo.accountId, {
    MarathonId: MARATHON_ID,
    DifficultyNumber: 1,
    DeckNumber: 1,
    IsSkip: true,
  } as Decoded);
  const cfg = marathonConfig(MARATHON_ID)!;

  // Test UseRaidStaminaRecoveryItem now that raid stamina is 150 (< 200).
  const { raidStaminaRecoveryItemId } = await resolveRaidMarathonItemIds(MARATHON_ID);
  assert.equal(raidStaminaRecoveryItemId, RAID_STAMINA_ITEM);
  await grantItem(solo.playerId, RAID_STAMINA_ITEM, 10);
  const recoverRes = await call('Marathon:UseRaidStaminaRecoveryItem', solo.accountId, {
    MarathonId: MARATHON_ID,
    Amount: 1,
  } as Decoded);
  assert.equal(n((recoverRes.UserMarathonInfo as Decoded).CurrentRaidStamina), 160);
  assert.equal(await getItemAmount(solo.playerId, RAID_STAMINA_ITEM), 9);

  // Refill to >= max and verify ALREADY_MAXIMUM_STAMINA error.
  const recoverMax = await call('Marathon:UseRaidStaminaRecoveryItem', solo.accountId, {
    MarathonId: MARATHON_ID,
    Amount: 4,
  } as Decoded);
  assert.equal(n((recoverMax.UserMarathonInfo as Decoded).CurrentRaidStamina), 200);
  await assert.rejects(
    () =>
      call('Marathon:UseRaidStaminaRecoveryItem', solo.accountId, {
        MarathonId: MARATHON_ID,
        Amount: 1,
      } as Decoded),
    (err: unknown) => err instanceof AppRpcError && err.code === ERROR_CODE.ALREADY_MAXIMUM_STAMINA,
  );

  // Host finds their own raid in ProgressingQuests and can FinishRaid after a solo kill.
  const listBeforeFinish = await call('Marathon:ListRaid', solo.accountId, {
    MarathonId: MARATHON_ID,
  } as Decoded);
  const progressing = (listBeforeFinish.ProgressingQuests as Decoded[]) ?? [];
  assert.ok(progressing.length >= 1, 'solo host sees own open raid in ProgressingQuests');
  const raidId = s(progressing[0].RaidId);

  // Force the solo raid near ClearScore via DB then deliver the solo killing hit via JoinRaid.
  await db
    .update(marathonRaids)
    .set({ totalScore: 26_099_999 })
    .where(eq(marathonRaids.id, raidId));
  const killJoin = await call('Marathon:JoinRaid', solo.accountId, {
    MarathonId: MARATHON_ID,
    RaidId: raidId,
    DeckNumber: 1,
    IsSkip: true,
    DifficultyNumber: 1,
  } as Decoded);
  assert.equal(killJoin.Finished, false);
  const killResult = killJoin.RaidResult as Decoded;
  assert.equal(killResult.IsClear, true);
  assert.ok(((killResult.ClearRewards as Decoded[]) ?? []).length > 0);
  assert.ok(((killResult.MvpRewards as Decoded[]) ?? []).length > 0);
  assert.equal((startRes.RaidResult as Decoded).IsClear, false);

  const stateAfterClear = await loadMarathonState(solo.playerId, cfg, Date.now());
  assert.equal(stateAfterClear.clearedRaidDifficulties?.['1'], true);
});
