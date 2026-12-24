import { and, eq, isNull, ne, or, sql } from 'drizzle-orm';
import userShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_User.ts';
import cardShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_UserCard.ts';
import { register, type RpcContext } from './handlers.ts';
import { db } from '../db/client.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import { accounts, players, playerEntities } from '../db/schema.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { friendIds, publicUserIdOf } from './friendLinks.ts';
import { allocateDeckNumber, deleteDeck, listElements, saveDeck } from './playerState.ts';
import { accessoryFitsCharacter, photoFitsCharacter } from '../live/equipment.ts';
import { getAccessory, listCardsByIds } from '../master/index.ts';
import { GRPC_STATUS, RpcError } from './errors.ts';
import { decodeMessage, msgRegistry, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';

const USER_DECK_MSG = 'Solis.Common.Proto.Transaction.UserDeck';
const DECK_POSITION_MSG = 'Solis.Common.Proto.Api.UserDeckPosition';
const DECK_SAVE_RESPONSE_MSG = 'Solis.Common.Proto.Api.DeckSaveResponse';
const COMMON_RESPONSE_MSG = 'Solis.Common.Proto.Api.CommonResponse';
const UPDATED_DATA_MSG = 'Solis.Common.Proto.Api.UpdatedData';
const DECK_DELETE_RESPONSE_MSG = 'Solis.Common.Proto.Api.DeckDeleteResponse';
const DELETED_DATA_MSG = 'Solis.Common.Proto.Api.DeletedData';
const DECK_POSITIONS_INVALID_MSG = 'Deck:Save: deck positions and cards must be unique, with positions in 1..5';

register('Deck:BuddyList', async ctx => {
  const me = await playerForAccount(accountOf(ctx), ctx.name);
  const friends = new Set(await friendIds(me.id));
  const profiles = await db.select({ player: players, blob: playerEntities.blob })
    .from(players)
    .innerJoin(accounts, eq(accounts.id, players.accountId))
    .innerJoin(playerEntities, and(eq(playerEntities.playerId, players.id), eq(playerEntities.kind, 'User')))
    .where(and(ne(players.id, me.id), isNull(accounts.deletedAt), eq(accounts.isBanned, false)))
    .orderBy(sql`${accounts.lastLoginAt} desc nulls last`, players.id);
  const friendCards: Decoded[] = [];
  const otherCards: Decoded[] = [];
  // Look up only the selected buddy card, never a player's full collection.
  for (let offset = 0; offset < profiles.length; offset += 50) {
    const candidates = profiles.slice(offset, offset + 50).map(({ player, blob }) => ({
      player, user: decodeMessage(userShape, new Reader(Buffer.from(blob, 'base64'))),
    })).filter(({ player, user }) => user.BuddyCardId && (friends.has(player.id) || otherCards.length < 3));
    if (candidates.length === 0) continue;
    const cards = await db.select({ id: playerEntities.playerId, blob: playerEntities.blob })
      .from(playerEntities).where(and(eq(playerEntities.kind, 'Cards'), or(...candidates.map(({ player, user }) =>
        and(eq(playerEntities.playerId, player.id), eq(playerEntities.entityKey, user.BuddyCardId))))));
    const byOwner = new Map(cards.map(c => [c.id, c.blob]));
    for (const { player, user } of candidates) {
      const card = byOwner.get(player.id);
      const isFriend = friends.has(player.id);
      if (!card || (!isFriend && otherCards.length >= 3)) continue;
      const list = isFriend ? friendCards : otherCards;
      list.push({
        __msg: 'Solis.Common.Proto.Api.DeckBuddyUserCardInfo',
        UserId: publicUserIdOf(player), ManagerName: user.Name ?? player.name,
        UserCard: decodeMessage(cardShape, new Reader(Buffer.from(card, 'base64'))),
      });
    }
  }
  return {
    __msg: ctx.responseShape, FriendBuddyUserCardInfos: friendCards, NotFriendBuddyUserCardInfos: otherCards,
    CommonResponse: commonResponse({}),
  };
});

/**
 * Checks the positions a `Deck:Save` request builds. Returns the error message
 * when there are more than 5 entries, a Position that is not an integer in
 * 1..5, two entries with the same Position, or two entries with the same
 * non-empty CardId. Entries with an empty CardId are allowed. Returns null when
 * the positions are valid.
 */
export function validateDeckPositions(positions: Decoded[]): string | null {
  if (positions.length > 5) return DECK_POSITIONS_INVALID_MSG;
  const seenPositions = new Set<number>();
  const seenCards = new Set<string>();
  for (const p of positions) {
    const position = p.Position;
    if (typeof position !== 'number' || !Number.isInteger(position) || position < 1 || position > 5) {
      return DECK_POSITIONS_INVALID_MSG;
    }
    if (seenPositions.has(position)) return DECK_POSITIONS_INVALID_MSG;
    seenPositions.add(position);
    const cardId = p.CardId ? String(p.CardId) : '';
    if (cardId) {
      if (seenCards.has(cardId)) return DECK_POSITIONS_INVALID_MSG;
      seenCards.add(cardId);
    }
  }
  return null;
}

async function validateEquipmentWearers(playerId: string, positions: Decoded[], tx: Executor): Promise<void> {
  const equipped = positions.filter(p => p.CardId && (p.PhotoIds?.length || p.Part1AccessoryId || p.Part2AccessoryId));
  if (!equipped.length) return;
  const cards = await listCardsByIds(equipped.map(p => String(p.CardId)));
  const photos = equipped.some(p => p.PhotoIds?.length) ? await listElements(playerId, 'Photos', tx) : [];
  const allowedByPhoto = new Map(photos.map(p => [p.PhotoId, p.CharacterIds as string[] | undefined]));
  for (const p of equipped) {
    const wearer = cards.find(c => c.Id === p.CardId)?.CharacterId ?? '';
    for (const id of p.PhotoIds ?? []) {
      if (!photoFitsCharacter(wearer, allowedByPhoto.get(id))) {
        throw new RpcError('photo is not equipable by this idol', GRPC_STATUS.INVALID_ARGUMENT);
      }
    }
    for (const id of [p.Part1AccessoryId, p.Part2AccessoryId]) {
      if (id && !accessoryFitsCharacter(wearer, (await getAccessory(String(id)))?.CharacterId)) {
        throw new RpcError('accessory cannot be equipped by this card', GRPC_STATUS.INVALID_ARGUMENT);
      }
    }
  }
}

/**
 * `Deck:Save` — server-authoritative. Persists the client's submitted deck name
 * and positions for the authenticated player and echoes the resulting
 * `Decks`/`DeckPositions` in `CommonResponse.UpdatedData`. Replaces the captured
 * replay response, so any deck (not just the one in the corpus) is editable.
 */
/**
 * Body of `Deck:Save`, exported so Marathon:SaveDeck can reuse it unchanged.
 * `req` carries `Number`, `Name` and `UserDeckPositions`.
 */
export async function saveDeckRequest(ctx: RpcContext, req: Decoded): Promise<Decoded> {
  const accountId = ctx.auth.ok ? ctx.auth.claims?.sub : undefined;
  if (!accountId) throw new Error('Deck:Save: unauthenticated');
  const [pl] = await db.select().from(players).where(eq(players.accountId, accountId)).limit(1);
  if (!pl) throw new Error('Deck:Save: no player for account');

  // `Number` 0 asks for a new deck: the server assigns the next number in the
  // account's deck sequence and echoes it (solis-server deck/save.go). Any
  // other value edits that deck.
  const requested = Number(req.Number ?? 0);
  const submittedName = String(req.Name ?? '');
  const submitted = Array.isArray(req.UserDeckPositions) ? (req.UserDeckPositions as Decoded[]) : [];

  const ownedCards = await ownedCardIds(pl.id);
  const positions: Decoded[] = [];
  for (const p of submitted) {
    const cardId = p.CardId == null ? '' : String(p.CardId);
    if (cardId && ownedCards.size > 0 && !ownedCards.has(cardId)) {
      ctx.fastifyReq.log.warn({ deckNumber: requested, cardId }, 'deck save references unowned card');
    }
    positions.push({
      __msg: DECK_POSITION_MSG,
      Number: requested,
      Position: Number(p.Position ?? 0),
      CardId: cardId || undefined,
      Part1AccessoryId: p.Part1AccessoryId,
      Part2AccessoryId: p.Part2AccessoryId,
      PhotoIds: Array.isArray(p.PhotoIds) ? p.PhotoIds : undefined,
      CostumeId: p.CostumeId,
      BuddyUserId: p.BuddyUserId,
      HairId: p.HairId,
    });
  }

  const invalid = validateDeckPositions(positions);
  if (invalid) throw new RpcError(invalid, GRPC_STATUS.INVALID_ARGUMENT);

  const { number, name, user, removed } = await withPlayerTx(pl.id, async (tx) => {
    await validateEquipmentWearers(pl.id, positions, tx);
    const alloc = requested === 0 ? await allocateDeckNumber(pl.id, tx) : { number: requested, user: null };
    // The client normally sends the name; the reference server falls back to
    // this one when it is empty.
    const deckName = requested === 0 && submittedName === '' ? `ユニット${alloc.number}` : submittedName;
    for (const p of positions) p.Number = alloc.number;
    const removedPositions = await saveDeck(pl.id, { Number: alloc.number, Name: deckName }, positions, tx);
    return { number: alloc.number, name: deckName, user: alloc.user, removed: removedPositions };
  });

  ctx.fastifyReq.log.info(
    {
      accountId,
      serverUserId: pl.id,
      deckNumber: number,
      positions: positions.length,
      slots: positions.map((p) => `${p.Position}:${p.CardId ?? ''}`),
      removed,
    },
    'deck save (server-authoritative)',
  );

  return {
    __msg: DECK_SAVE_RESPONSE_MSG,
    CommonResponse: {
      __msg: COMMON_RESPONSE_MSG,
      UpdatedData: {
        __msg: UPDATED_DATA_MSG,
        // A new deck advances `User.DeckSequence`; the client names the next
        // new deck from it.
        User: user ?? undefined,
        Decks: [{ __msg: USER_DECK_MSG, Number: number, Name: name }],
        DeckPositions: positions,
      },
      // Slots the save vacated: the client drops them so the card is not shown twice.
      ...(removed.length > 0
        ? {
            DeletedData: {
              __msg: DELETED_DATA_MSG,
              DeckPositions: removed.map((position) => ({ __msg: DECK_POSITION_MSG, Number: number, Position: position })),
            },
          }
        : {}),
    },
  } as Decoded;
}

register('Deck:Save', async (ctx) => {
  const req = ctx.request;
  if (!req) throw new Error('Deck:Save: missing request');
  return saveDeckRequest(ctx, req);
}, { ownsState: true });

/**
 * `Deck:Delete` — removes the deck with the requested `Number` and its
 * positions for the authenticated player, and reports both in
 * `CommonResponse.DeletedData`. Deleting a deck that does not exist succeeds
 * and still reports the deck number.
 */
register('Deck:Delete', async (ctx) => {
  const req = ctx.request;
  if (!req) throw new Error('Deck:Delete: missing request');

  const accountId = ctx.auth.ok ? ctx.auth.claims?.sub : undefined;
  if (!accountId) throw new Error('Deck:Delete: unauthenticated');
  const [pl] = await db.select().from(players).where(eq(players.accountId, accountId)).limit(1);
  if (!pl) throw new Error('Deck:Delete: no player for account');

  const number = Number(req.Number ?? 0);
  if (!Number.isInteger(number) || number <= 0) {
    throw new RpcError('Deck:Delete: a positive deck number is required', GRPC_STATUS.INVALID_ARGUMENT);
  }

  const removed = await withPlayerTx(pl.id, (tx) => deleteDeck(pl.id, number, tx));

  ctx.fastifyReq.log.info(
    { accountId, serverUserId: pl.id, deckNumber: number, positions: removed.length },
    'deck delete',
  );

  return {
    __msg: DECK_DELETE_RESPONSE_MSG,
    CommonResponse: {
      __msg: COMMON_RESPONSE_MSG,
      UpdatedData: { __msg: UPDATED_DATA_MSG },
      DeletedData: {
        __msg: DELETED_DATA_MSG,
        Decks: [{ __msg: USER_DECK_MSG, Number: number }],
        DeckPositions: removed.map((position) => ({ __msg: DECK_POSITION_MSG, Number: number, Position: position })),
      },
    },
  } as Decoded;
}, { ownsState: true });

async function ownedCardIds(playerId: string): Promise<Set<string>> {
  const shape = msgRegistry.get('Solis.Common.Proto.Transaction.UserCard');
  if (!shape) return new Set();
  const rows = await db
    .select()
    .from(playerEntities)
    .where(eq(playerEntities.playerId, playerId));
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.kind !== 'Cards') continue;
    const el = decodeMessage(shape, new Reader(Uint8Array.from(Buffer.from(r.blob, 'base64'))));
    if (el.CardId != null) ids.add(String(el.CardId));
  }
  return ids;
}
