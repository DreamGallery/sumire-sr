// Pure raid domain logic tests. No database, no player state IO.
//
//   node --test src/services/marathon/raid.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { RAID_STAMINA_DEFAULTS } from './eventInfo.ts';
import {
  applyRaidDamage,
  classifyRaidForPlayer,
  isRaidFinished,
  liveQuestFromRaidRows,
  raidClearRewardId,
  raidQuestUnlockState,
  raidStaminaCost,
  rankRaidParticipants,
  resolveRaidRewardResources,
  shouldGrantRaidClearRewards,
} from './raidLogic.ts';
import type { RaidQuestRow } from './eventInfo.ts';
import type { MarathonState } from './state.ts';
import { applyStaminaItems, currentRaidStamina } from './state.ts';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const BASE = 1_700_000_000_000;

// ---------------------------------------------------------------------------
// applyRaidDamage
// ---------------------------------------------------------------------------

test('damage: partial hit leaves HP and does not clear', () => {
  const result = applyRaidDamage({ clearScore: 1000, totalScore: 0, cleared: false }, 400);
  assert.deepEqual(result, {
    beforeScore: 0,
    afterScore: 400,
    remainingHp: 600,
    cleared: false,
    justCleared: false,
  });
});

test('damage: exact clear lands remainingHp on 0 and clears once', () => {
  const result = applyRaidDamage({ clearScore: 1000, totalScore: 600, cleared: false }, 400);
  assert.deepEqual(result, {
    beforeScore: 600,
    afterScore: 1000,
    remainingHp: 0,
    cleared: true,
    justCleared: true,
  });
});

test('damage: overkill keeps the full score but clamps HP to 0', () => {
  const result = applyRaidDamage({ clearScore: 1000, totalScore: 0, cleared: false }, 5000);
  assert.equal(result.afterScore, 5000);
  assert.equal(result.remainingHp, 0);
  assert.equal(result.cleared, true);
});

test('damage: repeated hits accumulate and only the clearing hit is justCleared', () => {
  let state = { clearScore: 1000, totalScore: 0, cleared: false };
  const hits: boolean[] = [];
  for (const damage of [300, 300, 300, 200]) {
    const result = applyRaidDamage(state, damage);
    hits.push(result.justCleared);
    state = { clearScore: state.clearScore, totalScore: result.afterScore, cleared: result.cleared };
  }
  assert.equal(state.totalScore, 1100);
  assert.equal(state.cleared, true);
  assert.deepEqual(hits, [false, false, false, true]);
});

test('damage: negative, NaN and fractional damage are clamped and floored', () => {
  const negative = applyRaidDamage({ clearScore: 1000, totalScore: 100, cleared: false }, -500);
  assert.equal(negative.afterScore, 100);
  assert.equal(negative.cleared, false);

  const nan = applyRaidDamage({ clearScore: 1000, totalScore: 100, cleared: false }, Number.NaN);
  assert.equal(nan.afterScore, 100);

  const fractional = applyRaidDamage({ clearScore: 1000, totalScore: 0, cleared: false }, 12.9);
  assert.equal(fractional.afterScore, 12);
});

test('damage: already-cleared raid never reports justCleared again', () => {
  const result = applyRaidDamage({ clearScore: 1000, totalScore: 1200, cleared: true }, 500);
  assert.equal(result.cleared, true);
  assert.equal(result.justCleared, false);
});

test('damage: clearScore 0 needs positive damage to clear', () => {
  assert.equal(applyRaidDamage({ clearScore: 0, totalScore: 0, cleared: false }, 0).cleared, false);
  assert.equal(applyRaidDamage({ clearScore: 0, totalScore: 0, cleared: false }, 1).cleared, true);
});

// ---------------------------------------------------------------------------
// raidStaminaCost
// ---------------------------------------------------------------------------

test('raid stamina: host pays full cost', () => {
  assert.equal(raidStaminaCost(120, false, 500), 120);
});

test('raid stamina: friend discount is applied per mille, floored', () => {
  assert.equal(raidStaminaCost(120, true, 0), 120);
  assert.equal(raidStaminaCost(120, true, 500), 60);
  assert.equal(raidStaminaCost(120, true, 250), 90);
  assert.equal(raidStaminaCost(101, true, 500), 50);
});

test('raid stamina: discount rate is clamped to 0..1000', () => {
  assert.equal(raidStaminaCost(120, true, 5000), 0);
  assert.equal(raidStaminaCost(120, true, -100), 120);
});

test('raid stamina: cost is floored and never negative', () => {
  assert.equal(raidStaminaCost(50.9, false, 0), 50);
  assert.equal(raidStaminaCost(-10, false, 0), 0);
});

// ---------------------------------------------------------------------------
// rankRaidParticipants
// ---------------------------------------------------------------------------

const participant = (playerId: string, score: number, joinedAt?: Date | number) => ({
  playerId,
  score,
  joinedAt,
});

test('ranking: competition ranks skip after ties', () => {
  const ranked = rankRaidParticipants([
    participant('c', 200),
    participant('a', 300),
    participant('b', 200),
    participant('d', 50),
  ]);
  assert.deepEqual(
    ranked.map((r) => [r.participant.playerId, r.rank]),
    [
      ['a', 1],
      ['b', 2],
      ['c', 2],
      ['d', 4],
    ],
  );
  assert.deepEqual(
    ranked.map((r) => r.isMvp),
    [true, false, false, false],
  );
});

test('ranking: equal scores share a rank (1, 1, 3) and both are MVP', () => {
  const ranked = rankRaidParticipants([
    participant('b', 500, BASE + 2),
    participant('a', 500, BASE + 1),
    participant('c', 400),
  ]);
  assert.deepEqual(
    ranked.map((r) => [r.participant.playerId, r.rank, r.isMvp]),
    [
      ['a', 1, true],
      ['b', 1, true],
      ['c', 3, false],
    ],
  );
});

test('ranking: ties break by join time then player id', () => {
  const ranked = rankRaidParticipants([
    participant('z', 10, new Date(BASE + 5)),
    participant('y', 10, new Date(BASE + 1)),
    participant('x', 10),
    participant('w', 10),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.participant.playerId),
    ['w', 'x', 'y', 'z'],
  );
});

test('ranking: a zero top score is not MVP', () => {
  const ranked = rankRaidParticipants([participant('a', 0), participant('b', 0)]);
  assert.deepEqual(
    ranked.map((r) => [r.rank, r.isMvp]),
    [
      [1, false],
      [1, false],
    ],
  );
});

test('ranking: empty list stays empty', () => {
  assert.deepEqual(rankRaidParticipants([]), []);
});

// ---------------------------------------------------------------------------
// isRaidFinished / classifyRaidForPlayer
// ---------------------------------------------------------------------------

const openRaid = { cleared: false, finishedAt: null, expiresAt: new Date(BASE + HOUR_MS) };
const closedRaid = { cleared: false, finishedAt: new Date(BASE), expiresAt: new Date(BASE + HOUR_MS) };

test('isRaidFinished: cleared, host-finished and expired all count as finished', () => {
  assert.equal(isRaidFinished(openRaid, BASE), false);
  assert.equal(isRaidFinished({ ...openRaid, cleared: true }, BASE), true);
  assert.equal(isRaidFinished(closedRaid, BASE), true);
  assert.equal(isRaidFinished(openRaid, BASE + HOUR_MS), true);
});

test('classification: open raid is joinable when not joined, progressing when joined', () => {
  assert.equal(classifyRaidForPlayer(openRaid, undefined, BASE), 'joinable');
  assert.equal(classifyRaidForPlayer(openRaid, { rewardClaimed: false }, BASE), 'progressing');
});

test('classification: expired raid splits into finished, history and hidden', () => {
  const now = BASE + HOUR_MS;
  assert.equal(classifyRaidForPlayer(openRaid, { rewardClaimed: false }, now), 'finished');
  assert.equal(classifyRaidForPlayer(openRaid, { rewardClaimed: true }, now), 'history');
  assert.equal(classifyRaidForPlayer(openRaid, undefined, now), 'hidden');
});

test('classification: cleared raid is finished regardless of the clock', () => {
  const cleared = { ...openRaid, cleared: true };
  assert.equal(classifyRaidForPlayer(cleared, { rewardClaimed: false }, BASE), 'finished');
  assert.equal(classifyRaidForPlayer(cleared, { rewardClaimed: true }, BASE), 'history');
});

// ---------------------------------------------------------------------------
// shouldGrantRaidClearRewards
// ---------------------------------------------------------------------------

test('clear rewards: only a cleared raid with an unclaimed participant is granted', () => {
  assert.equal(shouldGrantRaidClearRewards({ cleared: true }, { rewardClaimed: false }), true);
  assert.equal(shouldGrantRaidClearRewards({ cleared: true }, { rewardClaimed: true }), false);
  assert.equal(shouldGrantRaidClearRewards({ cleared: false }, { rewardClaimed: false }), false);
});

// ---------------------------------------------------------------------------
// raid stamina regen and items (shared 200 / 3 min / +10 defaults)
// ---------------------------------------------------------------------------

test('raid stamina defaults are 200 max, 3 minutes per point', () => {
  assert.equal(RAID_STAMINA_DEFAULTS.maxStamina, 200);
  assert.equal(RAID_STAMINA_DEFAULTS.recoveryMinutes, 3);
});

test('raid stamina: missing state starts full', () => {
  assert.deepEqual(currentRaidStamina({}, BASE), { stamina: 200, updated: BASE });
});

test('raid stamina: one point per 3 minutes, capped at 200', () => {
  const state = { raidStamina: 196, raidStaminaUpdatedTime: BASE };
  const interval = 3 * MINUTE_MS;
  assert.deepEqual(currentRaidStamina(state, BASE + interval / 2), { stamina: 196, updated: BASE });
  assert.deepEqual(currentRaidStamina(state, BASE + interval), { stamina: 197, updated: BASE + interval });
  assert.deepEqual(currentRaidStamina(state, BASE + 2 * interval), { stamina: 198, updated: BASE + 2 * interval });
  assert.deepEqual(currentRaidStamina(state, BASE + 10 * interval), { stamina: 200, updated: BASE + 10 * interval });
});

test('raid stamina: full stamina does not bank time', () => {
  assert.deepEqual(currentRaidStamina({ raidStamina: 200, raidStaminaUpdatedTime: BASE }, BASE + HOUR_MS), {
    stamina: 200,
    updated: BASE + HOUR_MS,
  });
});

test('raid stamina: clock never moves backwards', () => {
  const state = { raidStamina: 100, raidStaminaUpdatedTime: BASE };
  assert.deepEqual(currentRaidStamina(state, BASE - HOUR_MS), { stamina: 100, updated: BASE });
});

test('raid stamina items: a candy restores +10 and may overfill the cap', () => {
  assert.deepEqual(applyStaminaItems({ stamina: 195, max: 200, perItem: 10, amount: 1 }), { stamina: 205 });
  assert.deepEqual(applyStaminaItems({ stamina: 150, max: 200, perItem: 10, amount: 5 }), { stamina: 200 });
});

test('raid stamina items: using an item at full stamina throws', () => {
  assert.throws(() => applyStaminaItems({ stamina: 200, max: 200, perItem: 10, amount: 1 }));
});

test('raid stamina items: amount above the usable count throws', () => {
  assert.throws(() => applyStaminaItems({ stamina: 195, max: 200, perItem: 10, amount: 2 }));
});

// ---------------------------------------------------------------------------
// raidQuestUnlockState
// ---------------------------------------------------------------------------

const MARATHON_ID = 'marathon-test';

const RAID_ROW: RaidQuestRow = {
  Id: 'raid-quest-test',
  UnlockConditionId: 'unlock-gate',
  Difficulties: [
    { DifficultyNumber: 1, UnlockConditionId: '' },
    { DifficultyNumber: 2, UnlockConditionId: null },
    { DifficultyNumber: 3, UnlockConditionId: '' },
    { DifficultyNumber: 4, UnlockConditionId: '' },
    { DifficultyNumber: 5, UnlockConditionId: '' },
    { DifficultyNumber: 6, UnlockConditionId: `${MARATHON_ID}-difficulty-1-02` },
  ],
};

const GATE_QUEST_ID = `${MARATHON_ID}-quest-4`;

const questRows = [
  { Id: `${MARATHON_ID}-quest-1`, Order: 1 },
  { Id: `${MARATHON_ID}-quest-2`, Order: 2 },
  { Id: `${MARATHON_ID}-quest-3`, Order: 3 },
  { Id: GATE_QUEST_ID, Order: 4 },
];

function stateWithGateClears(clearedDiffs: number[], clearedRaid: number[] = []): MarathonState {
  const diffs: Record<string, { cleared: boolean; highestScore: number; rankType: number; plus: number }> = {};
  for (const diff of clearedDiffs) diffs[String(diff)] = { cleared: true, highestScore: 0, rankType: 0, plus: 0 };
  const clearedRaidDifficulties: Record<string, true> = {};
  for (const diff of clearedRaid) clearedRaidDifficulties[String(diff)] = true;
  return {
    stamina: 10,
    staminaUpdatedTime: BASE,
    quests: { [GATE_QUEST_ID]: { last: 0, diffs } },
    clearedRaidDifficulties,
  };
}

test('unlock: locked before the No.4 gate quest is cleared', () => {
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, stateWithGateClears([]), questRows);
  assert.equal(flags.unlocked, false);
  assert.deepEqual([...(flags.unlockedDifficulties ?? [])], []);
});

test('unlock: No.4 level 1 unlocks difficulty 1-5, not 6', () => {
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, stateWithGateClears([1]), questRows);
  assert.equal(flags.unlocked, true);
  assert.deepEqual([...(flags.unlockedDifficulties ?? [])].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('unlock: No.4 level 2 also unlocks difficulty 6', () => {
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, stateWithGateClears([1, 2]), questRows);
  assert.equal(flags.unlocked, true);
  assert.deepEqual([...(flags.unlockedDifficulties ?? [])].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
});

test('unlock: a raid without an UnlockConditionId is unlocked from the start', () => {
  const flags = raidQuestUnlockState(
    MARATHON_ID,
    { ...RAID_ROW, UnlockConditionId: null },
    stateWithGateClears([]),
    questRows,
  );
  assert.equal(flags.unlocked, true);
  assert.deepEqual([...(flags.unlockedDifficulties ?? [])].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('unlock: missing raid row reports locked and no difficulties', () => {
  const flags = raidQuestUnlockState(MARATHON_ID, null, stateWithGateClears([1]), questRows);
  assert.equal(flags.unlocked, false);
  assert.deepEqual([...(flags.unlockedDifficulties ?? [])], []);
});

test('unlock: gate falls back to the highest-Order quest when No.4 is absent', () => {
  const rows = [
    { Id: `${MARATHON_ID}-quest-1`, Order: 1 },
    { Id: `${MARATHON_ID}-quest-9`, Order: 9 },
  ];
  const state = stateWithGateClears([]);
  state.quests = {
    [`${MARATHON_ID}-quest-1`]: { last: 0, diffs: { 1: { cleared: true, highestScore: 0, rankType: 0, plus: 0 } } },
    [`${MARATHON_ID}-quest-9`]: { last: 0, diffs: {} },
  };
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, state, rows);
  assert.equal(flags.unlocked, false);
});

test('unlock: gate tie on Order goes to the lexicographically largest Id', () => {
  const rows = [
    { Id: 'aaa', Order: 4 },
    { Id: 'bbb', Order: 4 },
  ];
  const state = stateWithGateClears([]);
  state.quests = {
    aaa: { last: 0, diffs: { 1: { cleared: true, highestScore: 0, rankType: 0, plus: 0 } } },
    bbb: { last: 0, diffs: {} },
  };
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, state, rows);
  assert.equal(flags.unlocked, false);
});

test('unlock: clear only counts on the highest cleared difficulty key', () => {
  const state: MarathonState = {
    stamina: 10,
    staminaUpdatedTime: BASE,
    quests: {
      [GATE_QUEST_ID]: {
        last: 0,
        diffs: {
          1: { cleared: true, highestScore: 0, rankType: 0, plus: 0 },
          2: { cleared: false, highestScore: 0, rankType: 0, plus: 0 },
        },
      },
    },
  };
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, state, questRows);
  assert.equal(flags.unlocked, true);
  assert.deepEqual([...(flags.unlockedDifficulties ?? [])].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test('unlock: state written before raid clears existed reports no cleared difficulties', () => {
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, stateWithGateClears([1]), questRows);
  assert.deepEqual([...(flags.clearedDifficulties ?? [])], []);
});

test('unlock: clearedDifficulties holds positive integer keys only', () => {
  const state: MarathonState = {
    stamina: 10,
    staminaUpdatedTime: BASE,
    quests: {},
    clearedRaidDifficulties: { 1: true, 3: true, 0: true, abc: true, 2: false } as unknown as Record<string, true>,
  };
  const flags = raidQuestUnlockState(MARATHON_ID, RAID_ROW, state, questRows);
  assert.deepEqual([...(flags.clearedDifficulties ?? [])].sort((a, b) => a - b), [1, 3]);
});

// ---------------------------------------------------------------------------
// raidClearRewardId / resolveRaidRewardResources
// ---------------------------------------------------------------------------

test('reward id: difficulty number is zero-padded', () => {
  assert.equal(raidClearRewardId('raid-x', 1), 'rd-raid-x-clear-01');
  assert.equal(raidClearRewardId('raid-x', 12), 'rd-raid-x-clear-12');
});

test('rewards: empty amounts scale with difficulty', () => {
  const grants = resolveRaidRewardResources(
    [
      { ResourceType: 8, ResourceId: 'gold', Amount: null },
      { ResourceType: 1, ResourceId: 'item-ladder_pt_20240101-raid', Amount: null },
      { ResourceType: 1, ResourceId: 'item-some_ticket', Amount: null },
    ],
    3,
  );
  assert.deepEqual(grants, [
    { resourceType: 8, resourceId: '', amount: 3000 },
    { resourceType: 1, resourceId: 'item-ladder_pt_20240101-raid', amount: 300 },
    { resourceType: 1, resourceId: 'item-some_ticket', amount: 3 },
  ]);
});

test('rewards: explicit amounts are floored and not scaled', () => {
  const grants = resolveRaidRewardResources([{ ResourceType: 8, Amount: '250' }], 5);
  assert.deepEqual(grants, [{ resourceType: 8, resourceId: '', amount: 250 }]);
});

test('rewards: type 999, unknown zero types and id-less items are dropped', () => {
  const grants = resolveRaidRewardResources(
    [
      { ResourceType: 999, ResourceId: 'x', Amount: 10 },
      { ResourceType: 0, ResourceId: 'x', Amount: 10 },
      { ResourceType: 1, ResourceId: null, Amount: 10 },
      { ResourceType: 3, ResourceId: 'card-x', Amount: 2 },
    ],
    1,
  );
  assert.deepEqual(grants, [{ resourceType: 3, resourceId: 'card-x', amount: 2 }]);
});

test('rewards: difficulty below 1 counts as 1', () => {
  const grants = resolveRaidRewardResources([{ ResourceType: 8, Amount: 0 }], 0);
  assert.deepEqual(grants, [{ resourceType: 8, resourceId: '', amount: 1000 }]);
});

// ---------------------------------------------------------------------------
// liveQuestFromRaidRows
// ---------------------------------------------------------------------------

test('live quest: raid params merge with the difficulty and ClearScore becomes a number', () => {
  const quest = liveQuestFromRaidRows(
    {
      Id: 'raid-quest-1',
      StageId: 'stage-1',
      MusicId: 'music-1',
      MusicChartPatternId: 'pattern-1',
      Position1AttributeType: 1,
      Position2AttributeType: 2,
      Position3AttributeType: 3,
      Position4AttributeType: 4,
      Position5AttributeType: 5,
      ActiveSkillWeightPermil: 100,
      SpecialSkillWeightPermil: 200,
      SkillStaminaWeightPermil: 300,
      StaminaRecoveryWeightPermil: 400,
      BeatDanceWeightPermil: 500,
      BeatVocalWeightPermil: 600,
      BeatVisualWeightPermil: 700,
      MaxCapacity: 5,
      QuestPressureId: 'pressure-1',
      QuestCharacterAdvantageId: 'char-1',
      QuestAudienceAdvantageId: 'audience-1',
      MoodType: 2,
      LiveBonusGroupId: 'bonus-1',
    },
    {
      DifficultyNumber: 2,
      DifficultyLevel: 10,
      MentalThreshold: 150,
      ClearScore: '26100000',
      RewardManagerExp: 12,
      RewardCardExp: 34,
    },
  );

  assert.equal(quest.Id, 'raid-quest-1');
  assert.equal(quest.StageId, 'stage-1');
  assert.equal(quest.Position5AttributeType, 5);
  assert.equal(quest.SpecialSkillWeightPermil, 200);
  assert.equal(quest.MaxCapacity, 5);
  assert.equal(quest.LiveBonusGroupId, 'bonus-1');
  assert.equal(quest.DifficultyLevel, 10);
  assert.equal(quest.MentalThreshold, 150);
  assert.equal(quest.ClearScore, 26_100_000);
  assert.equal(typeof quest.ClearScore, 'number');
  assert.equal(quest.RewardManagerExp, 12);
  assert.equal(quest.RewardCardExp, 34);
});

test('live quest: missing difficulty values fall back to 0', () => {
  const quest = liveQuestFromRaidRows({ Id: 'raid-quest-2' }, {});
  assert.equal(quest.Id, 'raid-quest-2');
  assert.equal(quest.ClearScore, 0);
  assert.equal(quest.DifficultyLevel, 0);
  assert.equal(quest.MentalThreshold, 0);
  assert.equal(quest.RewardManagerExp, 0);
  assert.equal(quest.RewardCardExp, 0);
});
