// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { readStructuredRows, STRUCTURED_DIR } from '../db/masterTables.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import { getCostume, getQuest } from '../master/index.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { cardReleaseFromRows } from './cardRelease.ts';
import { EXERCISE_DECKS, exerciseCatalog } from './catalogs.ts';
import { ConditionEvaluator } from './conditions.ts';
import { AppRpcError, ERROR_ACTION, ERROR_CODE, NotImplementedError } from './errors.ts';
import { register } from './handlers.ts';
import { getSingleton, putSingleton } from './playerState.ts';

type Table = Parameters<typeof readStructuredRows>[0];

function rows(table: Table): Decoded[] {
  if (!existsSync(join(STRUCTURED_DIR, table + '.json'))) throw new NotImplementedError('Exercise');
  return readStructuredRows(table);
}

function required(table: Table, id: string, key = 'Id'): Decoded {
  const row = rows(table).find(row => row[key] === id);
  if (!row) throw new Error(`Exercise: missing ${table} row`);
  return row;
}

async function availableLesson(playerId: string, id: string, tx: Executor): Promise<Decoded> {
  const catalog = await exerciseCatalog(new ConditionEvaluator(playerId, Date.now(), tx));
  if (catalog === undefined) throw new NotImplementedError('Exercise');
  const lesson = catalog?.lessons.find(row => row.Id === id);
  if (!lesson || !catalog?.exercises.some(info => info.ExerciseId === id && info.Unlocked)) {
    throw new AppRpcError(ERROR_CODE.CONDITION_INVALID, ERROR_ACTION.CONTINUE_DIALOG, 'Exercise: lesson unavailable');
  }
  return lesson;
}

function invalid(reason: string): never {
  throw new AppRpcError(ERROR_CODE.INVALID_ARGUMENT, ERROR_ACTION.CONTINUE_DIALOG, 'Exercise: ' + reason);
}

function inventory(items: Decoded[], key: string) {
  const quantities = new Map<string, number>();
  for (const item of items) quantities.set(item[key], (quantities.get(item[key]) ?? 0) + item.Amount);
  return quantities;
}

function take(stock: Map<string, number>, id: string) {
  const amount = stock.get(id);
  if (!amount || amount < 1) invalid('equipment unavailable or already used');
  stock.set(id, amount - 1);
}

// Rental cards and equipment belong to the lesson. Never use the player's
// inventory, enhanced cards or normal live decks to complete these slots.
export function exerciseRental(exercise: Decoded, editable: Decoded[], complete: boolean) {
  if (editable.length > 5) invalid('too many positions');
  const user = required('ExerciseUser', exercise.ExerciseUserId);
  const fixed: Decoded[] = exercise.ExerciseDeckId ? required('ExerciseDeck', exercise.ExerciseDeckId).Positions : [];
  const allowed = new Set(required('ExerciseCardGroup', exercise.ExerciseCardGroupId, 'GroupId').CardIds);
  const photoStock = inventory(exercise.ExercisePhotoGroupId
    ? required('ExercisePhotoGroup', exercise.ExercisePhotoGroupId, 'GroupId').Photos : [], 'PhotoAllInOneId');
  const accessoryStock = inventory(exercise.ExerciseAccessoryGroupId
    ? required('ExerciseAccessoryGroup', exercise.ExerciseAccessoryGroupId, 'GroupId').Accessories : [], 'AccessoryId');
  const positions = [...fixed, ...editable];
  const slots = new Set<number>();
  const cardIds = new Set<string>();
  for (const { Position, CardId } of positions) {
    if (!Number.isInteger(Position) || Position < 1 || Position > 5 || slots.has(Position)) invalid('invalid or fixed position');
    if (!CardId || cardIds.has(CardId)) invalid('missing or duplicate card');
    slots.add(Position);
    cardIds.add(CardId);
  }
  if (complete && slots.size !== 5) invalid('all five positions are required');
  const cards = new Map(rows('Card').filter(c => cardIds.has(c.Id)).map(c => [c.Id, c]));
  if (cards.size !== cardIds.size) invalid('unknown card');
  // The structured photo rows include CharacterIds, which the DB projection omits.
  const photos = new Map((photoStock.size ? rows('PhotoAllInOne') : [])
    .filter(p => photoStock.has(p.Id)).map(p => [p.Id, p]));
  const accessories = new Map((accessoryStock.size ? rows('Accessory') : [])
    .filter(a => accessoryStock.has(a.Id)).map(a => [a.Id, a]));
  const releases = photoStock.size ? rows('CardLevelRelease') : [];
  const groups = new Map((accessoryStock.size ? rows('Character') : []).map(c => [c.Id, c.CharacterGroupId]));
  for (const slot of editable) {
    if (!allowed.has(slot.CardId)) invalid('card unavailable for this lesson');
    const card = cards.get(slot.CardId)!;
    const ids: string[] = slot.PhotoAllInOneIds ?? [];
    if (ids.length) {
      const levels = releases.filter(r => r.Id === card.CardLevelReleaseId).map(({ Level, Targets }) => ({ Level, Targets }));
      const limit = cardReleaseFromRows(card, user.CardLevel, 0, levels, []).photoEquipableCount;
      if (ids.length > limit) invalid('too many photos');
    }
    for (const id of ids) {
      take(photoStock, id);
      const photo = photos.get(id);
      if (!photo || (photo.CharacterIds?.length && !photo.CharacterIds.includes(card.CharacterId))) {
        invalid('photo does not fit this card');
      }
    }
    for (const part of [1, 2]) {
      const id = slot[`Part${part}AccessoryId`];
      if (!id) continue;
      take(accessoryStock, id);
      const accessory = accessories.get(id);
      if (accessory?.CategoryType !== part ||
        (accessory.CharacterId && accessory.CharacterId !== card.CharacterId) ||
        (accessory.CharacterGroupId && accessory.CharacterGroupId !== groups.get(card.CharacterId))) {
        invalid('accessory does not fit this slot');
      }
    }
  }
  positions.sort((a, b) => a.Position - b.Position);
  return { exercise, user, positions, cards, accessories, photos };
}

// Keep every scoring character's first appearance. A duplicate cannot borrow
// an appearance that belongs to a later position.
export function exerciseAppearances(ids: string[], roster: Decoded[]) {
  const reserved = new Set(ids);
  const shown = new Set<string>();
  return ids.map(id => {
    const costume = shown.has(id)
      ? roster.find(c => !reserved.has(c.CharacterId) && !shown.has(c.CharacterId))
      : roster.find(c => c.CharacterId === id);
    if (!costume) throw new Error('Exercise: missing rental appearance');
    shown.add(costume.CharacterId);
    return costume;
  });
}

export async function exerciseLineup(playerId: string, exerciseId: string, tx: Executor) {
  const exercise = await availableLesson(playerId, exerciseId, tx);
  const quest = await getQuest(exercise.QuestId);
  if (!quest || quest.AreaId !== 'area-exercise') throw new Error('Exercise: invalid quest');
  const saved = await getSingleton(playerId, EXERCISE_DECKS, tx);
  const rental = exerciseRental(exercise, saved?.[exerciseId] ?? [], true);
  const ids = rental.positions.map(p => rental.cards.get(p.CardId)!.CharacterId);
  const costumes = await Promise.all(exerciseAppearances(ids, rows('ExerciseCostume')).map(async row => {
    const costume = await getCostume(row.CostumeId);
    if (!costume || costume.CharacterId !== row.CharacterId) throw new Error('Exercise: invalid rental costume');
    return {
      __msg: 'Solis.Common.Proto.Api.LiveCharacterAssetInfo',
      CharacterId: row.CharacterId, CostumeId: row.CostumeId, HairId: costume.DefaultHairId,
    };
  }));
  return { ...rental, quest: quest as Decoded, costumes };
}

register('Exercise:SaveDeck', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  const id = ctx.request?.ExerciseId;
  return withPlayerTx(player.id, async tx => {
    const exercise = await availableLesson(player.id, id, tx);
    const positions: Decoded[] = (ctx.request?.Positions ?? []).map((p: Decoded) => ({
      Position: p.Position, CardId: p.CardId, Part1AccessoryId: p.Part1AccessoryId,
      Part2AccessoryId: p.Part2AccessoryId, PhotoAllInOneIds: p.PhotoAllInOneIds ?? [],
    }));
    exerciseRental(exercise, positions, false);
    const decks = await getSingleton(player.id, EXERCISE_DECKS, tx) ?? {};
    decks[id] = positions.sort((a, b) => a.Position - b.Position);
    await putSingleton(player.id, EXERCISE_DECKS, decks, tx);
    return { __msg: ctx.responseShape, CommonResponse: commonResponse({}) };
  });
}, { ownsState: true });

register('Exercise:ListAsset', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  return withPlayerTx(player.id, async tx => {
    const { costumes } = await exerciseLineup(player.id, ctx.request?.ExerciseId, tx);
    return { __msg: ctx.responseShape, CharacterAssets: costumes, CommonResponse: commonResponse({}) };
  });
}, { ownsState: true });
