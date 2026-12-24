// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import { randomInt } from 'node:crypto';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { readStructuredRows } from '../db/masterTables.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import { getCharacterActivityLevel, getItem } from '../master/index.ts';
import { accountOf, commonResponse, MAX_INT32, playerForAccount } from './activity.ts';
import { FAN_EVENT_FIELD, FAN_EVENT_RUN, fanEventCatalog } from './activityCatalog.ts';
import { validateActivityLineup } from './activityPromotion.ts';
import { ConditionEvaluator } from './conditions.ts';
import { AppRpcError, ERROR_ACTION, ERROR_CODE } from './errors.ts';
import { register } from './handlers.ts';
import { getItemAmount, spendItem } from './inventory.ts';
import { advanceUserMissions, MissionType } from './missionProgress.ts';
import { getSingleton, putElements, putSingleton } from './playerState.ts';

const SUPER_MODE = 1003;
const SPEED_UP = 1004;
const CHEER_UP = 1005;
const REWARD_UP = 1006;

// These parameters are absent from ActivityFanEvent master data.
const profiles = new Map([
  // Observed StartFanEvent and LoadFanEvent progress.
  ['act-fan-01:3', { coefficient: 1400, rankA: 90000 }],
  ['act-fan-02:31', { coefficient: 14000, rankA: 5090000 }],
  // Solis veteran profiles.
  ['act-fan-01:40', { coefficient: 17600, rankA: 4080000 }],
  ['act-fan-03:35', { coefficient: 22000, rankA: 15320000 }],
]);

// Home:Enter supplies the stamina costs, stage and experience requirement
// separately from the scoring profile. Only apply observed levels.
const levelSettings = new Map([
  ['act-fan-01:3', {
    RequiredStamina: 800, StepConsumptionStamina: 8, NextLevelRequiredExp: 1700,
    ActivityPerformanceId: 'handshake-stage-1',
  }],
  ['act-fan-01:33', {
    RequiredStamina: 1700, StepConsumptionStamina: 10, NextLevelRequiredExp: 36164,
    ActivityPerformanceId: 'handshake-stage-6',
  }],
  ['act-fan-02:31', {
    RequiredStamina: 1700, StepConsumptionStamina: 7, NextLevelRequiredExp: 51663,
    ActivityPerformanceId: 'photo-session-stage-6',
  }],
  ['act-fan-03:30', {
    RequiredStamina: 1800, StepConsumptionStamina: 5, NextLevelRequiredExp: 72328,
    ActivityPerformanceId: 'sign-stage-6',
  }],
]);

export function applyFanEventLevel(event: Decoded): boolean {
  const settings = levelSettings.get(event.Id + ':' + event.Level);
  if (!settings || Object.entries(settings).every(([k, v]) => event[k] === v)) return false;
  Object.assign(event, settings);
  return true;
}

export type FanEventEffect = {
  TargetCharacterId: string;
  SupportCharacterId?: string;
  StartStep: number;
  EndStep: number;
};

// Keep the plan and its timing in the same singleton as the wire progress.
// A repeated Fetch or a switch to background mode must see the same fans.
export type FanEventRun = {
  Progress: Decoded;
  RewardCoefficientPermyriads: number;
  ForegroundMillis: number;
  BackgroundMillis: number;
  BackgroundSince?: number;
  IntermediatePermil: number;
  CheerEffectPermil: number;
  SuperModeValue: number;
  RequiredCheerPoint: number;
  FetchStepsSize: number;
  BasePoints: Record<string, number>;
  PlannedThrough: Record<string, number>;
  SpecialFanSteps: Record<string, number[]>;
  CheerEffects: FanEventEffect[];
  SuperModeEffects: FanEventEffect[];
};

export async function requireFanEventRun(playerId: string, rpc: string, tx: Executor): Promise<FanEventRun> {
  const run = await getSingleton(playerId, FAN_EVENT_RUN, tx);
  if (!run?.Progress) {
    throw new AppRpcError(ERROR_CODE.CONDITION_INVALID, ERROR_ACTION.CONTINUE_DIALOG, `${rpc}: no active fan event`);
  }
  return run as FanEventRun;
}

export async function saveFanEventRun(playerId: string, run: FanEventRun | null, tx: Executor) {
  await putSingleton(playerId, FAN_EVENT_RUN, run, tx);
}

export function fanEventScore(progress: Decoded): number {
  return progress.Characters.reduce((sum: number, c: Decoded) => sum + Number(c.ActivityPoint ?? 0), 0);
}

export function fanEventRankPatterns(rankA: number): Decoded[] {
  const patterns: Decoded[] = [];
  function add(rank: number, plus: number, percent: number) {
    patterns.push({
      __msg: 'Solis.Common.Proto.Api.FanEventRankPattern', RankType: rank, Plus: plus,
      ThresholdPoint: Math.min(MAX_INT32, Math.floor(rankA * percent / 100)),
    });
  }
  for (let plus = 20; plus > 0; plus--) add(6, plus, plus === 1 ? 180 : 180 + plus * 10);
  for (const [rank, percent] of [[5, 140], [4, 100], [3, 60], [2, 30], [1, 0]]) add(rank, 0, percent);
  return patterns;
}

export function fanEventRank(progress: Decoded): { RankType: number; Plus: number } {
  const score = fanEventScore(progress);
  const rank = progress.RankPatterns.find((p: Decoded) => score >= (p.ThresholdPoint ?? 0));
  return { RankType: rank?.RankType ?? 1, Plus: rank?.Plus ?? 0 };
}

export function fanEventEffectAt(effects: FanEventEffect[], id: string, step: number) {
  return effects.find(e => e.TargetCharacterId === id && e.StartStep <= step && step <= e.EndStep);
}

export function ensureFanEventPlan(run: FanEventRun, id: string, through: number): void {
  const character = run.Progress.Characters.find((c: Decoded) => c.CharacterId === id);
  if (!character) throw new Error('fan event character is not active');
  const end = Math.min(through, character.MaxStep);
  const previous = run.PlannedThrough[id] ?? 0;
  if (end <= previous) return;
  const steps = run.SpecialFanSteps[id] ??= [];
  // Solis estimates a 5% chance per idol step.
  for (let step = previous + 1; step <= end; step++) {
    if (randomInt(20) === 0) steps.push(step);
  }
  run.PlannedThrough[id] = end;
}

export function fanEventStepHasSpecialFan(run: FanEventRun, id: string, step: number): boolean {
  return run.SpecialFanSteps[id]?.includes(step) ?? false;
}

function scale(points: number, permil: number): number {
  return Math.min(MAX_INT32, Math.floor(points * permil / 1000));
}

export function reconcileFanEventProgress(run: FanEventRun, now: number): boolean {
  const progress = run.Progress;
  let changed = false;
  for (const character of progress.Characters) {
    const id = character.CharacterId;
    const completed = character.CompletedStep ?? 0;
    // Unscored time spent in the foreground is not a background step.
    // Fall back to the remaining budget for runs saved without a clock.
    const anchor = run.BackgroundSince ?? character.FinishTime - (character.MaxStep - completed) * run.BackgroundMillis;
    const end = now >= character.FinishTime ? character.MaxStep
      : Math.min(character.MaxStep, completed + Math.floor((now - anchor) / run.BackgroundMillis));
    if (end <= completed) continue;
    ensureFanEventPlan(run, id, end);
    const idlePoints = Math.max(1, scale(run.BasePoints[id], run.IntermediatePermil));
    for (let step = completed + 1; step <= end; step++) {
      let points = idlePoints;
      if (fanEventEffectAt(run.CheerEffects, id, step)) points = scale(points, 1000 + run.CheerEffectPermil);
      if (fanEventEffectAt(run.SuperModeEffects, id, step)) points = scale(points, 1000 + run.SuperModeValue);
      character.ActivityPoint = Math.min(MAX_INT32, (character.ActivityPoint ?? 0) + points);
      if (fanEventStepHasSpecialFan(run, id, step)) {
        progress.CurrentCheerPoint = Math.min(MAX_INT32, (progress.CurrentCheerPoint ?? 0) + progress.SpecialFanCheerPoint);
        progress.NewSpecialFansCount = Math.min(MAX_INT32, (progress.NewSpecialFansCount ?? 0) + 1);
      }
    }
    character.CompletedStep = end;
    character.ActivityStamina = Math.max(0, character.ActivityStamina - (end - completed) * progress.StepConsumptionStamina);
    changed = true;
  }
  if (changed && run.BackgroundSince !== undefined && now >= run.BackgroundSince) {
    run.BackgroundSince = now - (now - run.BackgroundSince) % run.BackgroundMillis;
  }
  return changed;
}

export async function fanEventInfoForHome(
  playerId: string, now: number, evaluator: ConditionEvaluator, tx: Executor, skipUpdate: boolean,
) {
  const info = await fanEventCatalog(playerId, now, evaluator, tx);
  for (const event of info.FanEvents) applyFanEventLevel(event);
  const run = await getSingleton(playerId, FAN_EVENT_RUN, tx) as FanEventRun | null;
  if (!run) return info;
  if (reconcileFanEventProgress(run, now)) await saveFanEventRun(playerId, run, tx);
  const progress = run.Progress;
  const characters: Decoded[] = progress.Characters;
  return {
    ...info,
    // SkipUpdate returns just the slot until the completed run is claimed.
    FanEvents: skipUpdate ? [] : info.FanEvents,
    ActiveFanEvent: {
      __msg: 'Solis.Common.Proto.Api.ActiveFanEvent',
      CharacterIds: characters.map(c => c.CharacterId),
      Name: progress.ActivityFanEventName, SubName: progress.ActivityFanEventSubName,
      Level: progress.ActivityFanEventLevel, FinishTime: Math.max(...characters.map(c => c.FinishTime)),
      CurrentCheerPoint: progress.CurrentCheerPoint,
    },
  };
}

function rejectStart(code: number, reason: string): never {
  throw new AppRpcError(code, ERROR_ACTION.CONTINUE_DIALOG, 'Activity:StartFanEvent: ' + reason);
}

async function consumeItems(playerId: string, ids: string[], tx: Executor) {
  const items: Decoded[] = [];
  const values = new Map<number, number>();
  for (const id of ids) {
    const item = await getItem(id);
    const type = Number(item?.Type);
    const value = Number(item?.Value);
    if (![SPEED_UP, CHEER_UP, REWARD_UP].includes(type) || values.has(type) || !(value > 0)) {
      rejectStart(ERROR_CODE.INVALID_ARGUMENT, 'invalid or duplicate item type');
    }
    const amount = await getItemAmount(playerId, id, tx);
    if (amount < 1) rejectStart(ERROR_CODE.RESOURCE_NOT_ENOUGH, 'insufficient items');
    await spendItem(playerId, id, 1, tx);
    items.push({ __msg: 'Solis.Common.Proto.Transaction.UserItem', ItemId: id, Amount: amount - 1 });
    values.set(type, value);
  }
  return {
    items,
    speed: 1 + (values.get(SPEED_UP) ?? 0) / 1000,
    cheer: scale(4, 1000 + (values.get(CHEER_UP) ?? 0)),
    reward: Math.min(MAX_INT32, 10000 + (values.get(REWARD_UP) ?? 0)),
  };
}

async function fanEventSettings(speed: number) {
  const setting = readStructuredRows('Setting')[0];
  const superMode = await getItem('item-act_super_mode');
  const values = {
    ForegroundMillis: Math.floor(Number(setting?.SecondsPerActivityFanEventStep) * 1000 / speed),
    BackgroundMillis: Math.floor(Number(setting?.SecondsPerActivityFanEventBackgroundStep) * 1000 / speed),
    IntermediatePermil: Number(setting?.ActivityFanEventIntermediatePointCoefficientPermil),
    CheerEffectPermil: Number(setting?.ActivityFanEventCheerEffectValuePermil),
    RequiredCheerPoint: Number(setting?.ActivityFanEventRequiredCheerPoint),
    FetchStepsSize: Number(setting?.ActivityFanEventFetchStepsSize),
    SuperModeValue: Number(superMode?.Value),
  };
  if (superMode?.Type !== SUPER_MODE || values.BackgroundMillis < values.ForegroundMillis ||
      Object.values(values).some(n => !Number.isSafeInteger(n) || n <= 0)) {
    throw new Error('Activity:StartFanEvent: invalid fan event settings');
  }
  return values;
}

register('Activity:StartFanEvent', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  const req = ctx.request ?? {};
  return withPlayerTx(player.id, async tx => {
    const now = Date.now();
    if (await getSingleton(player.id, FAN_EVENT_RUN, tx)) {
      rejectStart(ERROR_CODE.CONDITION_INVALID, 'a fan event is already active');
    }
    const info = await fanEventCatalog(player.id, now, new ConditionEvaluator(player.id, now, tx), tx);
    const event = info.FanEvents.find((entry: Decoded) => entry.Id === req.ActivityFanEventId);
    if (!event?.IsUnlocked) rejectStart(ERROR_CODE.CONDITION_INVALID, 'fan event is locked or missing');
    if (applyFanEventLevel(event)) await putSingleton(player.id, FAN_EVENT_FIELD, info, tx);
    const master = readStructuredRows('ActivityFanEvent').find(row => row.Id === event.Id);
    const level = (master?.Levels as Decoded[] | undefined)?.find(row => row.Level === event.Level);
    if (!master || !level || !(event.StepConsumptionStamina > 0) || !(event.RequiredStamina > 0)) {
      throw new Error('Activity:StartFanEvent: invalid master level or stamina');
    }
    const { characters, infos } = await validateActivityLineup(
      player.id, event.ActivityPerformanceId, req.CharacterIds ?? [], req.CostumeIds ?? [], req.HairIds ?? [], now, tx,
    );
    const items = await consumeItems(player.id, req.ItemIds ?? [], tx);
    const settings = await fanEventSettings(items.speed);
    const profile = profiles.get(event.Id + ':' + event.Level);
    const coefficient = profile?.coefficient ?? 1000;
    const members: Decoded[] = [];
    const missions = new Map<string, Decoded>();
    const basePoints: Record<string, number> = {};
    let maximum = 0;
    for (const [i, character] of characters.entries()) {
      const stamina = Number(character.ActivityStamina ?? 0);
      const steps = Math.floor(stamina / event.StepConsumptionStamina);
      if (stamina < event.RequiredStamina || steps <= 0) rejectStart(ERROR_CODE.RESOURCE_NOT_ENOUGH, 'insufficient stamina');
      const stats = await getCharacterActivityLevel(character.ActivityLevel || 1);
      if (!stats?.BaseActivityPoint) throw new Error('Activity:StartFanEvent: missing character activity level');
      const base = Math.max(1, scale(stats.BaseActivityPoint, coefficient));
      basePoints[character.CharacterId] = base;
      maximum += steps * base;
      members.push({
        __msg: 'Solis.Common.Proto.Api.FanEventCharacterInfo', ...infos[i],
        ActivityStamina: stamina, FinishTime: now + steps * settings.BackgroundMillis, MaxStep: steps,
        CompletedStep: 0, ActivityPoint: 0, LastSavedActivityPoint: 0,
      });
      character.InActivity = true;
      character.StaminaUpdatedTime = now;
      const rows = await advanceUserMissions(
        player.id, MissionType.CharacterStartActivityFanEventCount, 1, [character.CharacterId], tx,
      );
      for (const row of rows) missions.set(row.MissionId, row);
    }
    const progress: Decoded = {
      __msg: 'Solis.Common.Proto.Api.FanEventProgress',
      ActivityFanEventId: master.Id, ActivityFanEventName: master.Name, ActivityFanEventSubName: level.Name,
      ActivityFanEventType: master.Type, ActivityFanEventLevel: level.Level, ActivityPerformanceId: event.ActivityPerformanceId,
      Characters: members, StartTime: now, StepConsumptionStamina: event.StepConsumptionStamina,
      StepActivityPointCoefficientPermil: coefficient, RankPatterns: fanEventRankPatterns(profile?.rankA ?? maximum),
      // Preserve the reversed Spine IDs observed in StartFanEvent responses.
      MaleNpcSpineId: 'female-00', FemaleNpcSpineId: 'male-00', SpecialFanCheerPoint: items.cheer,
      CurrentCheerPoint: 0, NewSpecialFansCount: 0, SpeedRate: items.speed,
    };
    await putElements(player.id, 'Characters', characters, tx);
    await saveFanEventRun(player.id, {
      ...settings, Progress: progress, RewardCoefficientPermyriads: items.reward, BasePoints: basePoints,
      PlannedThrough: {}, SpecialFanSteps: {}, CheerEffects: [], SuperModeEffects: [],
    }, tx);
    return {
      __msg: ctx.responseShape, Progress: progress,
      CommonResponse: commonResponse({ Characters: characters, Items: items.items, Missions: [...missions.values()] }),
    };
  });
}, { ownsState: true });
