import { existsSync } from 'node:fs';
import { join } from 'node:path';
import ExchangeListResponse from '@sumire-sr/protocol/gen/Solis_Common_Proto_Api_ExchangeListResponse.ts';
import { decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { db } from '../db/client.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import { readStructuredRows, STRUCTURED_DIR } from '../db/masterTables.ts';
import { getArea, getCard, getCostume, getItem, getPhotoPose, getPhotoRecipe, listRewardsByIds } from '../master/index.ts';
import { applyGrants, parseInlineRewardRef, parseRewardRef, type Grant } from '../master/reward.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { ConditionEvaluator } from './conditions.ts';
import { AppRpcError, ERROR_ACTION, ERROR_CODE, NotImplementedError } from './errors.ts';
import { register } from './handlers.ts';
import { getItemAmount, spendItem } from './inventory.ts';
import { incrementPurchase, listPurchaseCounts } from './purchases.ts';
import { getSingleton, listElements } from './playerState.ts';
import { getCorpusResponses } from './replay/corpus.ts';

// Only the published catalog comes from the data pack. Never pass through a
// captured CommonResponse, account balance, saved formation or unlock state.
function exchangeBooths(): Decoded[] {
  for (const bytes of getCorpusResponses('Exchange:List')) {
    const rows = decodeMessage(ExchangeListResponse, new Reader(bytes)).Booths;
    if (Array.isArray(rows) && rows.length) return rows;
  }
  throw new NotImplementedError('Exchange:List');
}

export function nextExchangeReset(type: number, now: number): number {
  const offset = 9 * 3600000;
  const date = new Date(now + offset);
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  switch (type) {
    case 1: return Date.UTC(y, m, d + 1) - offset;
    case 2: return Date.UTC(y, m, d + 7 - (date.getUTCDay() + 6) % 7) - offset;
    case 3: return Date.UTC(y, m + 1, 1) - offset;
    default: return 0;
  }
}

// The structured data can omit the ownership predicate for photo poses.
// Infer it only for an otherwise empty negated condition on a single pose.
async function exchangeUnlocks(playerId: string, conditions: ConditionEvaluator, items: Decoded[], exec: Executor) {
  const poses = new Set((await listElements(playerId, 'PhotoPoses', exec)).map(row => row.PhotoPoseId));
  const refs = items.map(row => row.RewardId).filter(id => id && !id.startsWith('rd_auto;'));
  const rewards = new Map((await listRewardsByIds(refs)).map(r => [r.Id, r.Resources as Decoded[]]));
  const fields = (row: Decoded) => Object.keys(row).filter(k => !k.startsWith('__') && row[k] != null);
  return async (item: Decoded) => {
    if (await conditions.satisfied(item.UnlockConditionId)) return true;
    const gate = (await conditions.conditionRow(item.UnlockConditionId))?.Settings as Decoded[] | undefined;
    const id = gate?.[0]?.NotSatisfyCondition?.ConditionId;
    if (!id || gate?.length !== 1 || fields(gate[0]).length !== 1 || gate[0].__unknown?.length) return false;
    const inner = (await conditions.conditionRow(id))?.Settings as Decoded[] | undefined;
    if (inner?.length !== 1 || fields(inner[0]).length || inner[0].__unknown?.length) return false;
    const reward = parseInlineRewardRef(item.RewardId ?? '') ?? rewards.get(item.RewardId)?.map(row => ({
      resourceType: row.ResourceType, resourceId: row.ResourceId,
    }));
    return reward?.length === 1 && reward[0].resourceType === 34 && !!reward[0].resourceId && !poses.has(reward[0].resourceId);
  };
}

function exchangeKey(id: string, reset: number) {
  return reset ? `${id}:${reset}` : id;
}

async function exchangeCatalog(playerId: string, now: number, exec: Executor) {
  const booths = exchangeBooths();
  const conditions = new ConditionEvaluator(playerId, now, exec);
  const rows = booths.flatMap(b => [b, ...(b.Exchanges ?? [])]);
  await conditions.prime(rows.flatMap(row => [row.ViewConditionId, row.UnlockConditionId]));
  const unlocked = await exchangeUnlocks(playerId, conditions, rows, exec);
  const counts = await listPurchaseCounts(playerId, 'exchange', exec);
  const visible: Decoded[] = [];
  for (const booth of booths) {
    if (!(await conditions.satisfied(booth.ViewConditionId))) continue;
    const exchanges: Decoded[] = [];
    for (const item of booth.Exchanges ?? []) {
      if (!(await conditions.satisfied(item.ViewConditionId))) continue;
      const reset = nextExchangeReset(item.ResetTimingType, now);
      const key = exchangeKey(item.Id, reset);
      exchanges.push({
        ...item, __unknown: [],
        Unlocked: await unlocked(item),
        NextResetTime: reset,
        LeftCount: Math.max(0, Number(item.ExchangeLimit ?? 0) - (counts.get(key) ?? 0)),
      });
    }
    visible.push({
      ...booth, __unknown: [], Exchanges: exchanges,
      NextResetTime: nextExchangeReset(booth.ResetTimingType, now),
      Unlocked: (!booth.EndTime || now <= Number(booth.EndTime)) && await conditions.satisfied(booth.UnlockConditionId),
    });
  }
  return visible;
}

register('Exchange:List', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  const booths = await exchangeCatalog(player.id, Date.now(), db);
  return { __msg: ctx.responseShape, Booths: booths, CommonResponse: commonResponse({}) };
});

// An exchange must deliver the whole reward. Do not charge for an unsupported
// resource, a duplicate unlock or a missing master row.
async function exchangeGrant(playerId: string, item: Decoded, count: number, tx: Executor): Promise<Grant> {
  const grants = await parseRewardRef(item.RewardId);
  if (grants.length !== 1) throw new NotImplementedError('Exchange:Execute');
  const grant = grants[0];
  const amount = grant.amount * count;
  const id = grant.resourceId;
  if (!id || !Number.isSafeInteger(amount) || amount <= 0) throw new Error('Exchange:Execute: invalid reward');
  if (grant.resourceType === 1) {
    if (!await getItem(id)) throw new Error('Exchange:Execute: unknown reward item');
    const before = await getItemAmount(playerId, id, tx);
    if (!Number.isSafeInteger(before + amount)) throw new Error('Exchange:Execute: item overflow');
    return { ...grant, amount };
  }
  if (amount !== 1) throw new NotImplementedError('Exchange:Execute');
  switch (grant.resourceType) {
    case 2:
      if (!await getCard(id)) throw new Error('Exchange:Execute: unknown card');
      if ((await listElements(playerId, 'Cards', tx)).some(card => card.CardId === id)) {
        throw new NotImplementedError('Exchange:Execute');
      }
      break;
    case 5:
      if (!await getCostume(id)) throw new Error('Exchange:Execute: unknown costume');
      break;
    case 7: // PhotoAllInOne checks the template in applyGrants.
      break;
    case 27:
      if (!await getPhotoRecipe(id)) throw new Error('Exchange:Execute: unknown photo recipe');
      break;
    case 34:
      if (!await getPhotoPose(id)) throw new Error('Exchange:Execute: unknown photo pose');
      break;
    default:
      throw new NotImplementedError('Exchange:Execute');
  }
  return grant;
}

register('Exchange:Execute', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  const { ExchangeId: id, Count: count } = ctx.request ?? {};
  if (!id || !Number.isSafeInteger(count) || count <= 0) {
    throw new AppRpcError(ERROR_CODE.INVALID_ARGUMENT, ERROR_ACTION.CONTINUE_DIALOG, 'Exchange:Execute: invalid request');
  }
  return withPlayerTx(player.id, async tx => {
    const now = Date.now();
    const booths = await exchangeCatalog(player.id, now, tx);
    const booth = booths.find(b => b.Exchanges.some((i: Decoded) => i.Id === id));
    const item = booth?.Exchanges.find((i: Decoded) => i.Id === id);
    if (!booth?.Unlocked || !item?.Unlocked) {
      throw new AppRpcError(ERROR_CODE.CONDITION_INVALID, ERROR_ACTION.CONTINUE_DIALOG, 'Exchange:Execute: unavailable item');
    }
    if (item.ExchangeLimit && count > item.LeftCount) {
      throw new AppRpcError(ERROR_CODE.CONDITION_INVALID, ERROR_ACTION.CONTINUE_DIALOG, 'Exchange:Execute: purchase limit exceeded');
    }
    const currency = booth.RequiredResourceId;
    if (booth.RequiredResourceType !== 1 || !currency) throw new NotImplementedError(ctx.name);
    const cost = Number(item.RequiredResourceAmount) * count;
    if (!Number.isSafeInteger(cost) || cost <= 0) throw new Error('Exchange:Execute: invalid price');
    const grant = await exchangeGrant(player.id, item, count, tx);
    const balance = await getItemAmount(player.id, currency, tx);
    if (!Number.isSafeInteger(balance) || balance < cost) {
      throw new AppRpcError(ERROR_CODE.RESOURCE_NOT_ENOUGH, ERROR_ACTION.CONTINUE_DIALOG, 'Exchange:Execute: insufficient balance');
    }
    await spendItem(player.id, currency, cost, tx);
    const { updated, results } = await applyGrants(player.id, [grant], tx);
    if (!updated || !results.length) {
      throw new AppRpcError(ERROR_CODE.CONDITION_INVALID, ERROR_ACTION.CONTINUE_DIALOG, 'Exchange:Execute: reward not granted');
    }
    const common = commonResponse(updated);
    if (!(updated.Items ?? []).some((i: Decoded) => i.ItemId === currency)) {
      if (balance === cost) common.DeletedData.Items = [{ ItemId: currency }];
      else (updated.Items ??= []).push({ ItemId: currency, Amount: balance - cost });
    }
    const key = exchangeKey(id, item.NextResetTime);
    await incrementPurchase(player.id, 'exchange', key, tx, count);
    const after = (await exchangeCatalog(player.id, now, tx)).find(b => b.Id === booth.Id);
    return {
      __msg: ctx.responseShape, Results: results, Booth: after,
      AfterExchangeItem: after?.Exchanges.find((i: Decoded) => i.Id === id) ??
        { ...item, LeftCount: Math.max(0, item.LeftCount - count), Unlocked: false },
      CommonResponse: common,
    };
  });
}, { ownsState: true });

// Exercise:Top includes the first seven lessons even before they unlock.
const INITIAL_EXERCISE_COUNT = 7;
export const EXERCISE_DECKS = 'ExerciseDecks';

export async function exerciseCatalog(conditions: ConditionEvaluator) {
  if (!existsSync(join(STRUCTURED_DIR, 'Exercise.json'))) return;
  const lessons = readStructuredRows('Exercise');
  const area = await getArea('area-exercise');
  if (!area || !(await conditions.satisfied(area.ViewConditionId))) return null;
  const unlocked = await conditions.satisfied(area.UnlockConditionId);
  await conditions.prime(lessons.flatMap(row => [
    String(row.ViewConditionId ?? ''), String(row.UnlockConditionId ?? ''),
  ]));
  const exercises: Decoded[] = [];
  let uncleared = false;
  for (const lesson of lessons) {
    if (!lesson.Id || !(await conditions.satisfied(String(lesson.ViewConditionId ?? '')))) continue;
    const available = unlocked && await conditions.satisfied(String(lesson.UnlockConditionId ?? ''));
    // The initial catalog only includes the first group. Later lessons follow
    // their own clear prerequisites, which need not be adjacent lesson IDs.
    if (!available && Number(lesson.Order) > INITIAL_EXERCISE_COUNT) continue;
    if (available && lesson.QuestId && !uncleared) {
      uncleared = !(await conditions.hasClearedQuest(String(lesson.QuestId)));
    }
    exercises.push({
      __msg: 'Solis.Common.Proto.Api.ExerciseInfo', ExerciseId: lesson.Id, Unlocked: available,
    });
  }
  return { exercises, lessons, uncleared };
}

export async function hasUnclearedExercise(conditions: ConditionEvaluator): Promise<boolean> {
  return (await exerciseCatalog(conditions))?.uncleared ?? false;
}

register('Exercise:Top', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  const catalog = await exerciseCatalog(new ConditionEvaluator(player.id, Date.now()));
  if (catalog === null) {
    throw new AppRpcError(ERROR_CODE.CONDITION_INVALID, ERROR_ACTION.CONTINUE_DIALOG, 'Exercise:Top: area unavailable');
  }
  if (!catalog) throw new NotImplementedError(ctx.name);
  const decks = await getSingleton(player.id, EXERCISE_DECKS);
  for (const info of catalog.exercises) {
    if (info.Unlocked) info.Positions = decks?.[info.ExerciseId] ?? [];
  }
  return { __msg: ctx.responseShape, Exercises: catalog.exercises, CommonResponse: commonResponse({}) };
});
