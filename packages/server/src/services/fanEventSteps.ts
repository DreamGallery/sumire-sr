// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import { randomInt } from 'node:crypto';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import { getItem } from '../master/index.ts';
import { accountOf, commonResponse, MAX_INT32, playerForAccount } from './activity.ts';
import { recordFanEventBest } from './activityFanEventRanking.ts';
import { AppRpcError, ERROR_ACTION, ERROR_CODE } from './errors.ts';
import {
  ensureFanEventPlan, fanEventEffectAt, fanEventRank, fanEventStepHasSpecialFan,
  reconcileFanEventProgress, requireFanEventRun, saveFanEventRun, type FanEventRun,
} from './fanEvent.ts';
import { register, type RpcContext } from './handlers.ts';
import { getItemAmount, spendItem } from './inventory.ts';
import { getSingleton, listElements, putSingleton } from './playerState.ts';

const SUPER_MODE_ITEM = 'item-act_super_mode';
const SUPER_MODE_TYPE = 1003;
const SUPER_MODE_STEPS = 25;
const CHEER_STEPS = 20;
const HAPPENING_CHEER = 1;
const HAPPENING_SPECIAL_FAN = 2;

function invalid(reason: string): never {
  throw new AppRpcError(ERROR_CODE.INVALID_ARGUMENT, ERROR_ACTION.CONTINUE_DIALOG, 'Activity:SaveFanEvent: ' + reason);
}

function addPoints(current: number, gain: number) {
  if (!Number.isSafeInteger(gain) || gain < 0 || gain > MAX_INT32 - current) invalid('invalid point gain');
  return current + gain;
}

// Fetch includes its cursor. Empty steps are implicit, but every participant
// needs an entry even when their entire window has no events.
export function issueFanEventSteps(run: FanEventRun, cursors: number[]): Decoded[] {
  const characters: Decoded[] = run.Progress.Characters;
  // The client asks for the next step even after a participant finishes.
  if (cursors.length !== characters.length || cursors.some((n, i) => {
    const { MaxStep, CompletedStep } = characters[i];
    return !Number.isInteger(n) || n < 0 || n > MaxStep + Number(CompletedStep === MaxStep);
  })) {
    throw new AppRpcError(ERROR_CODE.INVALID_ARGUMENT, ERROR_ACTION.CONTINUE_DIALOG,
      'Activity:FetchFanEventSteps: invalid step cursors');
  }
  return characters.map(({ CharacterId, MaxStep }, i) => {
    const cursor = cursors[i];
    const last = Math.min(MaxStep, cursor + run.FetchStepsSize);
    ensureFanEventPlan(run, CharacterId, last);
    const steps: Decoded[] = [];
    for (let step = Math.max(1, cursor); step <= last; step++) {
      const happenings: Decoded[] = [];
      if (fanEventStepHasSpecialFan(run, CharacterId, step)) {
        happenings.push({ Type: HAPPENING_SPECIAL_FAN });
      }
      const cheer = fanEventEffectAt(run.CheerEffects, CharacterId, step);
      if (cheer) happenings.push({ Type: HAPPENING_CHEER, CharacterId: cheer.SupportCharacterId });
      const fever = fanEventEffectAt(run.SuperModeEffects, CharacterId, step);
      if (fever || happenings.length) {
        steps.push({
          Step: step, Happenings: happenings,
          ItemEffects: fever ? [{ Type: SUPER_MODE_TYPE, Value: run.SuperModeValue }] : [],
        });
      }
    }
    return { CharacterId, Steps: steps };
  });
}

// The client computes tap quality and the resulting points. The server checks
// the maximum tap value using only effects already issued for that step.
export function applyFanEventResults(run: FanEventRun, results: Decoded[], now: number) {
  const progress = run.Progress;
  const characters: Decoded[] = progress.Characters;
  const byId = new Map(results.map(r => [r.CharacterId, r.StepResults ?? []]));
  if (results.length !== characters.length || byId.size !== results.length) invalid('one result per character required');
  let cheer = progress.CurrentCheerPoint ?? 0;
  const previousFinish = Math.max(...characters.map(c => Number(c.FinishTime)));
  progress.Characters = characters.map(c => {
    const steps: Decoded[] | undefined = byId.get(c.CharacterId);
    if (!steps) invalid('unknown character');
    const completed = c.CompletedStep ?? 0;
    const through = completed + steps.length;
    if (through > c.MaxStep) invalid('too many steps');
    ensureFanEventPlan(run, c.CharacterId, through);
    // Unfinished steps are budgeted at background speed. Recover the previous
    // save time from that budget so elapsed time cannot be spent twice.
    const anchor = Number(c.FinishTime) - (c.MaxStep - completed) * run.BackgroundMillis;
    const available = Math.max(0, now - anchor);
    let elapsed = 0;
    let points = c.ActivityPoint ?? 0;
    for (const [i, step] of steps.entries()) {
      if (step.Step !== completed + i + 1) invalid('steps must be sequential');
      const reduction = Number(step.ReductionMilliSeconds ?? 0);
      const fever = fanEventEffectAt(run.SuperModeEffects, c.CharacterId, step.Step);
      if (!Number.isSafeInteger(reduction) || reduction < 0 || reduction > (fever ? run.ForegroundMillis : 0)) {
        invalid('invalid step reduction');
      }
      elapsed += run.ForegroundMillis - reduction;
      if (elapsed > available) invalid('steps have not elapsed');
      const cheering = fanEventEffectAt(run.CheerEffects, c.CharacterId, step.Step);
      // Perfect taps earn the full base, not the intermediate (idle) coefficient.
      const limit = Math.floor(run.BasePoints[c.CharacterId] *
        (fever ? 1000 + run.SuperModeValue : 1000) *
        (cheering ? 1000 + run.CheerEffectPermil : 1000) / 1_000_000);
      const gain = step.ActivityPoint ?? 0;
      if (!Number.isSafeInteger(limit) || gain > limit) invalid('step point gain exceeds maximum');
      points = addPoints(points, gain);
      if (fanEventStepHasSpecialFan(run, c.CharacterId, step.Step)) {
        cheer = addPoints(cheer, progress.SpecialFanCheerPoint);
      }
    }
    return {
      ...c, CompletedStep: through, ActivityPoint: points, LastSavedActivityPoint: points,
      ActivityStamina: Math.max(0, c.ActivityStamina - steps.length * progress.StepConsumptionStamina),
      FinishTime: Math.max(Number(progress.StartTime), Number(c.FinishTime) - steps.length * run.BackgroundMillis + elapsed),
    };
  });
  run.BackgroundSince = now;
  progress.NewSpecialFansCount = 0;
  progress.CurrentCheerPoint = cheer;
  const finish = Math.max(...progress.Characters.map((c: Decoded) => c.FinishTime));
  return finish < previousFinish ? finish : undefined;
}

export function activateFanEventEffects(run: FanEventRun, itemId: string, cheer: boolean, owned: string[]) {
  const progress = run.Progress;
  const characters: Decoded[] = progress.Characters;
  const active = characters.filter(c => c.CompletedStep < c.MaxStep);
  if (!active.length || !(run.RequiredCheerPoint > 0)) invalid('no effect available');
  if (itemId) {
    if (itemId !== SUPER_MODE_ITEM || progress.UsedSuperModeItem) invalid('invalid or previously used FEVER item');
    progress.CurrentCheerPoint = addPoints(progress.CurrentCheerPoint, run.RequiredCheerPoint);
    progress.UsedSuperModeItem = true;
    for (const c of active) {
      run.SuperModeEffects.push({
        TargetCharacterId: c.CharacterId, StartStep: c.CompletedStep + 1,
        EndStep: Math.min(c.MaxStep, c.CompletedStep + SUPER_MODE_STEPS),
      });
    }
  }
  if (cheer) {
    if (progress.CurrentCheerPoint < run.RequiredCheerPoint) invalid('insufficient cheer points');
    const target = active[randomInt(active.length)];
    const working = new Set(characters.map(c => c.CharacterId));
    let supporters = owned.filter(id => !working.has(id));
    if (!supporters.length) supporters = owned.filter(id => id !== target.CharacterId);
    if (!supporters.length) invalid('no available supporter');
    progress.CurrentCheerPoint -= run.RequiredCheerPoint;
    run.CheerEffects.push({
      TargetCharacterId: target.CharacterId, SupportCharacterId: supporters[randomInt(supporters.length)],
      StartStep: target.CompletedStep + 1, EndStep: Math.min(target.MaxStep, target.CompletedStep + CHEER_STEPS),
    });
  }
}

export async function updateFanEventBest(playerId: string, progress: Decoded, now: number, tx: Executor) {
  const rank = fanEventRank(progress);
  const best = await getSingleton(playerId, 'ActivityFanEventProgress', tx) ?? {};
  const previous = best.BestScoreRankType ?? 0;
  if (rank.RankType > previous || (rank.RankType === previous && rank.Plus > Number(best.BestScoreRankPlus ?? 0))) {
    best.BestScoreRankType = rank.RankType;
    best.BestScoreRankPlus = rank.Plus;
    await putSingleton(playerId, 'ActivityFanEventProgress', best, tx);
  }
  await recordFanEventBest(playerId, progress, now, tx);
  return best;
}

async function withRun(ctx: RpcContext, action: (run: FanEventRun, playerId: string, tx: Executor) => Promise<Decoded>) {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  return withPlayerTx(player.id, async tx => {
    const run = await requireFanEventRun(player.id, ctx.name, tx);
    const response = await action(run, player.id, tx);
    await saveFanEventRun(player.id, run, tx);
    return { __msg: ctx.responseShape, ...response };
  });
}

register('Activity:LoadFanEvent', ctx => withRun(ctx, async run => {
  reconcileFanEventProgress(run, Date.now());
  return { Progress: run.Progress, CommonResponse: commonResponse({}) };
}), { ownsState: true });

register('Activity:FetchFanEventSteps', ctx => withRun(ctx, async run => ({
  CharacterSteps: issueFanEventSteps(run, ctx.request?.Steps ?? []), CommonResponse: commonResponse({}),
})), { ownsState: true });

register('Activity:SaveFanEvent', ctx => withRun(ctx, async (run, playerId, tx) => {
  const now = Date.now();
  const finish = applyFanEventResults(run, ctx.request?.CharacterResults ?? [], now);
  const updated: Decoded = {};
  const common = commonResponse(updated);
  if (finish !== undefined) updated.Notifications = [{ NotificationType: 1, Valid: true, StartTime: finish }];
  const itemId = ctx.request?.UseItemId ?? '';
  const cheer = !!ctx.request?.ExecCheer;
  let steps: Decoded[] = [];
  if (itemId || cheer) {
    const owned = cheer ? (await listElements(playerId, 'Characters', tx)).map(c => c.CharacterId) : [];
    activateFanEventEffects(run, itemId, cheer, owned);
    if (itemId) {
      if ((await getItem(itemId))?.Type !== SUPER_MODE_TYPE) invalid('incorrect FEVER item type');
      const balance = await getItemAmount(playerId, itemId, tx);
      if (balance < 1) {
        throw new AppRpcError(ERROR_CODE.RESOURCE_NOT_ENOUGH, ERROR_ACTION.CONTINUE_DIALOG,
          'Activity:SaveFanEvent: insufficient FEVER items');
      }
      await spendItem(playerId, itemId, 1, tx);
      if (balance === 1) common.DeletedData.Items = [{ ItemId: itemId }];
      else updated.Items = [{ ItemId: itemId, Amount: balance - 1 }];
    }
    const cursors = run.Progress.Characters.map((c: Decoded) => Math.min(c.MaxStep, c.CompletedStep + 1));
    steps = issueFanEventSteps(run, cursors);
  }
  updated.ActivityFanEventProgress = await updateFanEventBest(playerId, run.Progress, now, tx);
  return { CharacterSteps: steps, CommonResponse: common };
}), { ownsState: true });
