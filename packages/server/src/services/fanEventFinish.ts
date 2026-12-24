// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import { randomInt } from 'node:crypto';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { readStructuredRows } from '../db/masterTables.ts';
import { withPlayerTx } from '../db/tx.ts';
import { score64, scoreValue } from '../live/score64.ts';
import { getReward, getSetting, listRewardsByIds } from '../master/index.ts';
import { applyGrants, type Grant } from '../master/reward.ts';
import { accountOf, commonResponse, MAX_INT32, playerForAccount, RES_ITEM, RES_MANAGER_EXP } from './activity.ts';
import { FAN_EVENT_FIELD, fanEventCatalog } from './activityCatalog.ts';
import {
  activityLevelInfo, activityLevelProgress, rewardMessage, updateCharacterActivityLevel,
} from './activityPromotion.ts';
import { ConditionEvaluator } from './conditions.ts';
import { AppRpcError, ERROR_ACTION, ERROR_CODE } from './errors.ts';
import {
  applyFanEventLevel, fanEventRank, fanEventScore, reconcileFanEventProgress, requireFanEventRun, saveFanEventRun,
} from './fanEvent.ts';
import { updateFanEventBest } from './fanEventSteps.ts';
import { register } from './handlers.ts';
import { MissionType, reachUserMissions } from './missionProgress.ts';
import { getSingleton, listElements, putElements, putSingleton } from './playerState.ts';
import { fanEventWorkEnd, recordActivity } from './salary.ts';

const BASE = 10000;
const MAX_TICKETS = 113;
const RECIPE_CHANCE = 5000;
const RES_PHOTO_RECIPE = 27;

type FanConversion = { lightPpm: number; middlePpm: number };

// Observed amounts already include the rank bonus, but not a reward booster.
// The two conversion rates are estimates from aggregate tier changes.
const photoSessionA = {
  managerExp: 205395,
  characterExp: 263925,
  items: new Map([
    ['item-card_enhance', 1643121],
    ['item-card_skill', 995],
    ['item-gacha_ticket_piece-area-02', 148],
  ]),
  conversion: { lightPpm: 744, middlePpm: 2188 },
};

// Solis fan_event_profiles.yaml. Only A and S+ have measured veteran rewards.
// Other ranks, conversion rates and lower-level scaling are estimates.
const ranks = [
  { suffix: '', rate: 10000, exp: 180000, conversion: 45 },
  { suffix: 'C', rate: 11000, exp: 210000, conversion: 90 },
  { suffix: 'B', rate: 12000, exp: 235000, conversion: 135 },
  { suffix: 'A', rate: 14400, exp: 254299, conversion: 182 },
  { suffix: 'S', rate: 17000, exp: 260000, conversion: 210 },
  { suffix: 'S1', rate: 18900, exp: 267567, conversion: 234 },
];

function balance(event: Decoded, suffix: string, tickets: number) {
  if (event.Id === 'act-fan-01' && event.Level === 40) {
    return suffix === 'S1'
      ? { enhance: 975522, skill: 991, characterExp: 283140 }
      : { enhance: 1003590, skill: 987, characterExp: 283140 };
  }
  if (event.Id === 'act-fan-03' && event.Level === 35) {
    return { enhance: 653031, skill: 1211, characterExp: 269100 };
  }
  const [enhance, skill] = event.Type === 1 ? [1000000, 1000] : event.Type === 2 ? [650000, 1200] : [800000, 1100];
  const scale = (amount: number) => Math.max(1, Math.floor(amount * tickets / MAX_TICKETS));
  return { enhance: scale(enhance), skill: scale(skill), characterExp: undefined };
}

function recipeDrops(display: Decoded[], coefficient: number): Grant[] {
  const examples = new Set(display.filter(row => row.ResourceType === RES_PHOTO_RECIPE).map(row => row.ResourceId));
  if (!examples.size) return [];
  const recipes = readStructuredRows('PhotoRecipe');
  const group = (recipe: Decoded) => recipe.Level + ':' + recipe.PhotoRetouchEnhanceGroupId;
  const groups = new Set(recipes.filter(recipe => examples.has(recipe.Id)).map(group));
  const pool = recipes.filter(recipe => groups.has(group(recipe))).map(recipe => String(recipe.Id));
  if (!pool.length) throw new Error('Activity:FinishFanEvent: missing recipe pool');
  const attempts = Math.floor(coefficient / BASE) + Number(randomInt(BASE) < coefficient % BASE);
  const results: Grant[] = [];
  for (let i = 0; i < attempts && pool.length; i++) {
    if (randomInt(BASE) < RECIPE_CHANCE) {
      const [resourceId] = pool.splice(randomInt(pool.length), 1);
      results.push({ resourceType: RES_PHOTO_RECIPE, resourceId, amount: 1 });
    }
  }
  return results;
}

async function fanEventRewards(event: Decoded, rankType: number, coefficient: number) {
  const id = String(event.FixedRewardId ?? '').replace(/-view$/, '');
  const master = await getReward(id);
  if (!master) throw new Error('Activity:FinishFanEvent: missing reward');
  const rows = master.Resources as Decoded[];
  const suffix = ranks[rankType - 1]?.suffix;
  const variants = suffix ? rows.map((_, i) => id + '-' + String(i + 1).padStart(2, '0') + '-' + suffix) : [];
  const definitions = new Map((await listRewardsByIds([id + '-view', ...variants])).map(r => [r.Id, r.Resources as Decoded[]]));
  const rewards = fixedFanEventRewards(event, rankType, coefficient, rows, variants.map(v => definitions.has(v)));
  rewards.grants.push(...recipeDrops(definitions.get(id + '-view') ?? [], coefficient));
  return rewards;
}

export function fixedFanEventRewards(
  event: Decoded, rankType: number, coefficient: number, rows: Decoded[], rankedChannels: boolean[],
) {
  const rank = ranks[rankType - 1];
  if (!rank || !Number.isSafeInteger(coefficient) || coefficient <= 0) {
    throw new Error('Activity:FinishFanEvent: invalid reward settings');
  }
  const tickets = Number(rows.find(r => r.ResourceId === 'item-gacha_ticket_piece-area-02')?.Amount) || MAX_TICKETS;
  const profile = balance(event, rank.suffix, tickets);
  const measured = event.Id === 'act-fan-02' && event.Level === 31 && rank.suffix === 'A' ? photoSessionA : undefined;
  const grants: Grant[] = [];
  function add(resourceType: number, resourceId: string, base: number, rate: number) {
    const amount = Number(score64(base) * BigInt(rate) * BigInt(coefficient) / BigInt(BASE * BASE));
    if (!amount) return;
    const existing = grants.find(g => g.resourceType === resourceType && g.resourceId === resourceId);
    if (amount + (existing?.amount ?? 0) > MAX_INT32) throw new Error('Activity:FinishFanEvent: reward overflow');
    if (existing) existing.amount += amount;
    else grants.push({ resourceType, resourceId, amount });
  }
  add(RES_MANAGER_EXP, '', measured?.managerExp ?? Math.floor(rank.exp * tickets / MAX_TICKETS), BASE);
  for (const [i, row] of rows.entries()) {
    if (row.ResourceType !== RES_ITEM || !row.ResourceId) throw new Error('Activity:FinishFanEvent: invalid reward');
    const ranked = rankedChannels[i] ? measured?.items.get(row.ResourceId) : undefined;
    if (ranked !== undefined) {
      add(RES_ITEM, row.ResourceId, ranked, BASE);
      continue;
    }
    let amount = Number(row.Amount ?? 0);
    if (!amount && row.ResourceId === 'item-card_enhance') amount = profile.enhance;
    if (!amount && row.ResourceId === 'item-card_skill') amount = profile.skill;
    add(RES_ITEM, row.ResourceId, amount, rankedChannels[i] ? rank.rate : BASE);
  }
  return {
    grants,
    characterExp: measured?.characterExp ?? profile.characterExp,
    conversion: measured?.conversion ?? { lightPpm: rank.conversion, middlePpm: rank.conversion },
  };
}

export function convertFanEventFans(character: Decoded, conversion: FanConversion, setting: Decoded): void {
  const light = Number(character.LightFanAmount ?? 0);
  const middle = Number(character.MiddleFanAmount ?? 0);
  const heavy = Number(character.HeavyFanAmount ?? 0);
  const toMiddle = Math.round(light * conversion.lightPpm / 1000000);
  const toHeavy = Math.round(middle * conversion.middlePpm / 1000000);
  character.LightFanAmount = light - toMiddle;
  character.MiddleFanAmount = middle + toMiddle - toHeavy;
  character.HeavyFanAmount = heavy + toHeavy;
  character.AudienceCandidateAmount =
    Math.floor(character.LightFanAmount * setting.LiveLightFanAmountWeightPermil / 1000) +
    Math.floor(character.MiddleFanAmount * setting.LiveMiddleFanAmountWeightPermil / 1000) +
    Math.floor(character.HeavyFanAmount * setting.LiveHeavyFanAmountWeightPermil / 1000);
  for (const value of [character.LightFanAmount, character.MiddleFanAmount, character.HeavyFanAmount, character.AudienceCandidateAmount]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_INT32) throw new Error('Activity:FinishFanEvent: invalid fan amount');
  }
}

async function advanceEvent(event: Decoded, steps: number, conditions: ConditionEvaluator) {
  const master = readStructuredRows('ActivityFanEvent').find(row => row.Id === event.Id);
  if (!master) throw new Error('Activity:FinishFanEvent: missing event levels');
  const levels = master.Levels as Decoded[];
  await conditions.prime(levels.map(row => row.UnlockConditionId));
  let maxLevel = event.Level;
  for (const row of levels) {
    if (await conditions.satisfied(row.UnlockConditionId)) maxLevel = Math.max(maxLevel, row.Level);
  }
  const snapshot = () => activityLevelInfo(
    event.Level, event.Exp ?? 0,
    event.NextLevelRequiredExp > 0 && event.Exp >= event.NextLevelRequiredExp && !event.IsNextLevelUnlocked,
  );
  const initialLevel = event.Level;
  const requirements: Record<number, number> = {};
  // The animation uses each crossed level's threshold. Carry the last
  // known requirement forward where the server-only table is missing.
  const promote = async () => {
    while (event.NextLevelRequiredExp > 0) {
      const threshold = Number(event.NextLevelRequiredExp);
      requirements[event.Level] = threshold;
      const next = levels.find(row => row.Level === event.Level + 1);
      if (!next || !event.IsNextLevelUnlocked || event.Exp < threshold) break;
      event.Exp -= threshold;
      event.Level = next.Level;
      event.SubName = next.Name;
      const following = levels.find(row => row.Level === event.Level + 1);
      event.NextLevelUnlockConditionId = following?.UnlockConditionId ?? '';
      event.IsNextLevelUnlocked = !!following && await conditions.satisfied(following.UnlockConditionId);
      applyFanEventLevel(event);
      if (!following) event.NextLevelRequiredExp = 0;
    }
  };
  // A previously locked level can already have enough XP. Resolve that
  // overflow first so the client starts with a valid progress bar.
  await promote();
  const before = snapshot();
  event.Exp = Math.min(MAX_INT32, Number(event.Exp ?? 0) + steps * 3);
  await promote();
  if (event.Level !== initialLevel) {
    const rewardId = 'rd-' + event.Id + '-lv' + event.Level;
    event.FixedRewardId = await getReward(rewardId + '-view') ? rewardId + '-view' : rewardId;
  }
  const progress = activityLevelProgress(maxLevel, before, snapshot());
  progress.NextLevelRequiredExpMap = requirements;
  return progress;
}

register('Activity:FinishFanEvent', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  return withPlayerTx(player.id, async tx => {
    const run = await requireFanEventRun(player.id, ctx.name, tx);
    const now = Date.now();
    reconcileFanEventProgress(run, now);
    const progress = run.Progress;
    const slots: Decoded[] = progress.Characters;
    if (slots.length !== 3 || slots.some(c => !(c.MaxStep > 0) || c.CompletedStep !== c.MaxStep)) {
      throw new AppRpcError(ERROR_CODE.CONDITION_INVALID, ERROR_ACTION.CONTINUE_DIALOG, 'Activity:FinishFanEvent: not complete');
    }
    const conditions = new ConditionEvaluator(player.id, now, tx);
    const info = await fanEventCatalog(player.id, now, conditions, tx);
    const event = info.FanEvents.find((e: Decoded) => e.Id === progress.ActivityFanEventId);
    const setting = await getSetting();
    if (!event || !setting || !(progress.StepConsumptionStamina > 0)) throw new Error('Activity:FinishFanEvent: invalid run');
    const rank = fanEventRank(progress);
    const { grants, characterExp, conversion } = await fanEventRewards(event, rank.RankType, run.RewardCoefficientPermyriads);
    const roster = new Map((await listElements(player.id, 'Characters', tx)).map(c => [c.CharacterId, c]));
    const characters: Decoded[] = [];
    let steps = 0;
    for (const slot of slots) {
      const c = roster.get(slot.CharacterId);
      if (!c?.InActivity) throw new Error('Activity:FinishFanEvent: invalid character');
      c.ActivityStamina = slot.ActivityStamina % progress.StepConsumptionStamina;
      c.StaminaUpdatedTime = now;
      c.InActivity = false;
      c.ActivityExp = scoreValue(score64(c.ActivityExp) + BigInt(characterExp ?? slot.CompletedStep));
      await updateCharacterActivityLevel(c);
      convertFanEventFans(c, conversion, setting);
      characters.push(c);
      steps += slot.CompletedStep;
    }
    const level = await advanceEvent(event, steps, conditions);
    const total = await getSingleton(player.id, 'TotalCount', tx) ?? {};
    total.ActivityFanEventCount = scoreValue(score64(total.ActivityFanEventCount) + 1n);
    await putElements(player.id, 'Characters', characters, tx);
    await putSingleton(player.id, 'TotalCount', total, tx);
    await putSingleton(player.id, FAN_EVENT_FIELD, info, tx);
    const { updated } = await applyGrants(player.id, grants, tx);
    if (!updated) throw new Error('Activity:FinishFanEvent: no rewards applied');
    updated.Characters = characters;
    updated.TotalCount = total;
    updated.Notifications = [{ NotificationType: 1, Valid: false }];
    updated.ActivityFanEventProgress = await updateFanEventBest(player.id, progress, now, tx);
    if (updated.User?.ManagerLevel > 0) {
      updated.Missions = await reachUserMissions(player.id, MissionType.ManagerLevelAchievement, updated.User.ManagerLevel, [], tx);
    }
    const start = Number(progress.StartTime);
    for (const slot of slots) {
      const end = Math.min(now, fanEventWorkEnd(start, slot, run.BackgroundMillis));
      await recordActivity(player.id, start, end, 1, now, tx);
    }
    await saveFanEventRun(player.id, null, tx);
    return {
      __msg: ctx.responseShape, ActivityPoint: Math.min(MAX_INT32, fanEventScore(progress)), ...rank,
      Rewards: grants.map(rewardMessage), RankPatterns: progress.RankPatterns, ActivityLevelProgress: level,
      Characters: slots.map(({ CharacterId, CostumeId, HairId }) => ({ CharacterId, CostumeId, HairId })),
      CampaignEffects: [], CampaignDropRewards: [], CommonResponse: commonResponse(updated),
    };
  });
}, { ownsState: true });
