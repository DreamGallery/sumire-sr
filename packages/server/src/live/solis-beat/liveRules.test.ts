import assert from 'node:assert/strict';
import test from 'node:test';
import { applySkillDetails } from './detail.ts';
import { buildBattlePlayerScoreCandidates, parseEfficacyForLive, prepareMaster } from './master.ts';
import { GoRand } from './random.ts';
import {
  newOpeningEfficacy, newOpeningSkillStatus, newOpeningTarget, newSkillScoreAdvantage, newSoloBeatDecision, newSoloCardInput,
  newSoloChartDecision, newSoloMasterTables, newSoloQuest, newSoloSkillRuntime, newSoloTriggerContext, newTransitionSkillDetail,
  newTransitionSkillLevel, type OpeningEfficacy, type SoloCardInput, type UserCharacter,
} from './records.ts';
import { newSoloLiveState, type SoloLiveState } from './solo.ts';
import { decodeRecord, encodeRecord } from './wire.ts';

function matchState(size: 5 | 10 = 10) {
  const master = newSoloMasterTables();
  master.Setting.StatusEffectTypeStrengthList = [1n, 2n, 4n, 9n, 11n, 15n, 21n, 24n, 26n, 27n, 35n, 46n, 56n, 57n];
  master.Setting.StatusEffectTypeWeaknessDownList = [1001n, 1002n, 1003n];
  master.Setting.StatusEffectTypeWeaknessOtherList = [1004n, 1005n, 1006n, 1007n, 1008n, 1009n, 1010n];
  master.Setting.SkillEfficacyTypeWeaknessDownList = [30n, 31n, 32n];
  prepareMaster(master);
  const targets = [['self', 1n], ['center', 3n], ['opponent_center', 22n], ['opponent_all', 24n],
    ['opponent_same_position', 25n]] as const;
  for (const [id, type] of targets) {
    const target = newOpeningTarget({ ID: 'target-' + id, Type: type, IsOpponent: type >= 22n });
    master.Targets.set(target.ID, target);
  }
  const cards = Array.from({ length: size }, (_, i) => newSoloCardInput({
    CardIndex: i + 1, Vocal: 1000n, Stamina: 10n, MaxStamina: 10n,
  }));
  const quest = newSoloQuest({ MaxCapacity: 503n, BeatVocalWeightPermil: 1000n, AudienceAdvantageID: 'attendance' });
  return newSoloLiveState(master, quest, 0n, cards, size === 10, 7n);
}

function grant(state: SoloLiveState, actor: number, type: bigint, grade: bigint, maxGrade: bigint,
               target = 'self', extra: Partial<OpeningEfficacy> = {}, skill = 1) {
  const effect = newOpeningEfficacy({
    ID: 'grant-' + type, Type: type, Grade: grade, MaxGrade: maxGrade, SkillTargetID: 'target-' + target,
    Description: '[8ビート]', ...extra,
  });
  const parsed = parseEfficacyForLive(effect, state.master, state.isBattle);
  const level = newTransitionSkillLevel({ Details: [newTransitionSkillDetail({ EfficacyID: effect.ID })] });
  const ctx = newSoloTriggerContext({ ActorSlot: actor, ActorTeam: actor < 5 ? 0 : 1 });
  return applySkillDetails(state, 2n, actor, skill, level, [parsed], ctx, 0n, false, 1000n, 0n)[0][0];
}

test('reflected attribute downs return to the caster, including off-lane casts', () => {
  const state = matchState();
  grant(state, 5, 108n, 1n, 1n);
  grant(state, 5, 40n, 10n, 10n);
  grant(state, 2, 40n, 10n, 10n);
  const hit = grant(state, 2, 31n, 2n, 20n, 'opponent_center');
  assert.deepEqual(hit.TargetSlots, [3]);
  const effect = state.projectEffects(2).find(row => row.StatusType === 1002);
  assert.equal(effect?.Grade, 2n);
  assert.deepEqual(effect?.StatusReasons, [{ CardIndex: 3, SkillIndex: 1 }]);
  assert.equal(state.projectedStatusGrade(5, 1002), 0n);
  // A stage debuff takes the ordinary prevention path on the original target.
  assert.deepEqual(grant(state, -1, 31n, 2n, 20n, 'opponent_center').TargetSlots, []);
  grant(state, 2, 108n, 1n, 1n);
  grant(state, 0, 75n, 0n, 0n);
  assert.deepEqual(grant(state, 2, 31n, 2n, 20n, 'opponent_center').TargetSlots, [3]);
});

test('Cover takes same-lane and self hits in lane order on both teams', () => {
  for (const team of [0, 5]) {
    const state = matchState();
    for (let lane = 4; lane >= 0; lane--) {
      grant(state, team + lane, 75n, 0n, 0n);
      const original = (lane + 1) % 5;
      const caster = 5 - team + original;
      assert.deepEqual(grant(state, caster, 31n, 2n, 20n, 'opponent_same_position').TargetSlots, [team + lane + 1]);
    }
    assert.deepEqual(grant(state, team, 33n, 1n, 20n).TargetSlots, [team + 2]);
  }
});

test('each covered weakness hit checks prevention at the recipient and only partial prevention draws', () => {
  const state = matchState(), draws = new GoRand(7n);
  grant(state, 5, 40n, 10n, 10n);
  grant(state, 8, 75n, 0n, 0n);
  grant(state, 8, 40n, 7n, 10n);
  grant(state, 8, 108n, 1n, 1n);
  const landed = Array.from({ length: 5 }, () => draws.intn(1000)).filter(value => value >= 700).length;
  assert.ok(landed > 0 && landed < 5);
  // A stage has no caster card to reflect onto.
  const hit = grant(state, -1, 31n, 2n, 20n, 'opponent_all');
  assert.deepEqual(hit.TargetSlots, [9]);
  const effect = state.projectEffects(8).find(row => row.StatusType === 1002)!;
  assert.equal(effect.Grade, 2n * BigInt(landed));
  assert.deepEqual(effect.StatusReasons, Array(landed).fill({ CardIndex: 999, SkillIndex: 1 }));
  state.active[8] = [];
  assert.deepEqual(grant(state, 0, 31n, 2n, 20n, 'opponent_center').TargetSlots, []);
  assert.deepEqual(grant(state, 1, 31n, 2n, 20n, 'opponent_same_position').TargetSlots, [7]);
  assert.equal(state.rng.intn(1000), draws.intn(1000));
});

test('instant drains and erasures bind covered hits before removing Cover, while conversion stays in place', () => {
  const state = matchState();
  for (const slot of [5, 8]) {
    grant(state, slot, 14n, 7n, 20n);
    grant(state, slot, 40n, 10n, 10n);
    grant(state, slot, 108n, 1n, 1n);
    state.cards[slot].Stamina = 100n;
    state.skills[slot] = [newSoloSkillRuntime({ status: newOpeningSkillStatus({ CoolTime: 2n }) })];
  }
  grant(state, 8, 75n, 0n, 0n);
  const instant = (type: bigint, target: string, id: string) => grant(state, 0, type, 0n, 0n, target, { ID: id });
  assert.deepEqual(instant(72n, 'opponent_center', 'ef-status_effect_change-target-opponent_center-vocal_up-vocal_down').TargetSlots, [6]);
  assert.equal(state.projectedStatusGrade(5, 1002), 7n);
  assert.equal(state.projectedStatusGrade(8, 1002), 0n);
  const drain = instant(49n, 'opponent_all', 'ef-stamina_consumption-12-target-opponent_all');
  assert.deepEqual(drain.TargetSlots, [9]);
  assert.deepEqual(drain.TargetCardInfos, [{ TargetCardIndex: 9, Value: 60n }]);
  assert.equal(drain.Value, 0n);
  assert.deepEqual([state.cards[5].Stamina, state.cards[8].Stamina], [100n, 40n]);
  assert.deepEqual(instant(50n, 'opponent_center', 'ef-cool_time_increase-3-target-opponent_center').TargetSlots, [9]);
  assert.deepEqual([state.skills[5][0].status.CoolTime, state.skills[8][0].status.CoolTime], [2n, 5n]);
  assert.deepEqual(instant(51n, 'opponent_center', 'ef-strength_effect_erasing-vocal_up-target-opponent_center').TargetSlots, [9]);
  assert.equal(state.hasProjectedStatus(8, 2), false);
  assert.deepEqual(instant(65n, 'opponent_all', 'ef-strength_effect_erasing_all-target-opponent_all').TargetSlots, [9]);
  assert.equal(state.hasProjectedStatus(8, 26), false);
  assert.equal(state.hasProjectedStatus(5, 15), true);
});

test('grade decrease follows the longest grant through the temporary cap and shorter grant expiry', () => {
  const state = matchState();
  state.cards[5].StrengthModifiers.push({ EffectType: 27n, StatusEffectType: 2, Value: 2n });
  grant(state, 0, 71n, 10n, 10n, 'opponent_center', { Description: '[1ビート]' });
  grant(state, 7, 14n, 7n, 20n, 'center', { Description: '[2ビート]' }, 2);
  grant(state, 8, 14n, 11n, 20n, 'center', { Description: '[6ビート]' }, 3);
  grant(state, 5, 84n, 5n, 5n, 'self', { Description: '[6ビート]' });
  grant(state, 5, 40n, 10n, 10n);
  grant(state, 5, 108n, 1n, 1n);
  grant(state, 8, 75n, 0n, 0n);
  const decrease = () => grant(state, 0, 111n, 0n, 0n, 'opponent_center', { ID: 'ef-strength_effect_value_decrease-3-target-opponent_center' });
  assert.deepEqual(decrease().TargetSlots, [6]);
  const short = { CardIndex: 8, SkillIndex: 2 }, long = { CardIndex: 9, SkillIndex: 3 };
  const vocal = () => {
    const { Grade, Value, RemainingCharts, StatusReasons } = state.projectEffects(5).find(row => row.StatusType === 2)!;
    return [Grade, Value, RemainingCharts, StatusReasons];
  };
  assert.deepEqual(vocal(), [10n, 500n, 2, [short, long, long]]);
  state.tickEndOfChart();
  assert.deepEqual(vocal(), [19n, 950n, 1, [short, long, long]]);
  assert.equal(state.projectedStatusGrade(5, 35), 2n);
  assert.equal(state.projectedStatusValue(5, 15), 700n);
  state.tickEndOfChart();
  assert.deepEqual(vocal(), [10n, 500n, 4, [long, long]]);
  assert.deepEqual(decrease().TargetSlots, [6]);
  assert.equal(state.hasProjectedStatus(5, 35), false);
});

test('grade debits use the uncapped sum and expire when the status is exhausted', () => {
  const state = matchState();
  const decrease = (amount: number) => grant(state, 0, 111n, 0n, 0n, 'opponent_center', {
    ID: `ef-strength_effect_value_decrease-${amount}-target-opponent_center`,
  });
  grant(state, 5, 14n, 20n, 20n, 'center', { Description: '[2ビート]' });
  grant(state, 6, 14n, 20n, 20n, 'center', { Description: '[4ビート]' });
  grant(state, 5, 95n, 5n, 10n);
  grant(state, 5, 75n, 0n, 0n);
  decrease(4);
  assert.equal(state.projectedStatusGrade(5, 2), 20n);
  assert.equal(state.projectedStatusGrade(5, 46), 1n);
  state.tickEndOfChart();
  state.tickEndOfChart();
  assert.equal(state.projectedStatusGrade(5, 2), 16n);
  const grantTwo = () => grant(state, 7, 14n, 2n, 20n, 'center', { Description: '[6ビート]' });
  grantTwo();
  decrease(3);
  state.tickEndOfChart();
  state.tickEndOfChart();
  assert.equal(state.hasProjectedStatus(5, 2), false);
  assert.equal(state.hasProjectedStatus(5, 26), true);
  grantTwo();
  assert.equal(state.projectedStatusGrade(5, 2), 2n);
  assert.deepEqual(state.projectEffects(5).find(row => row.StatusType === 2)?.StatusReasons, [{ CardIndex: 8, SkillIndex: 1 }]);
});

test('Beat Boost charges the projected grade once on each affordable beat', () => {
  for (const size of [5, 10] as const) {
    const state = matchState(size);
    grant(state, 0, 109n, 1n, 20n);
    grant(state, 0, 109n, 2n, 20n);
    state.cards[0].Stamina = 6n;
    const decisions = newSoloChartDecision({
      Beats: state.cards.map(card => newSoloBeatDecision({ CardIndex: card.CardIndex, DrawPermil: 1000n, Critical: false })),
    });
    const beat = () => state.executeBeats(0, 1000n, 0n, decisions, [], undefined, [false, false], [false, false]);
    const first = beat();
    assert.equal(first[0].Score, 1450n);
    assert.equal(first[1].Score, 1000n);
    assert.equal(state.cards[0].Stamina, 0n);
    assert.equal(beat()[0].Score, 1000n);
    assert.equal(state.cumStaminaPaid[0], 6n);
    assert.equal(state.cumStaminaPaid.slice(1).every(cost => cost === 0n), true);
    assert.equal(state.projectedStatusGrade(0, 57), 3n);
  }
});

test('inversion rounds each grade bonus up and uses the restriction timer', () => {
  const state = matchState();
  grant(state, 0, 21n, 1n, 10n, 'self', { Description: '[2ビート]' });
  grant(state, 0, 21n, 1n, 10n, 'self', { Description: '[4ビート]' });
  grant(state, 0, 16n, 2n, 20n);
  grant(state, 0, 59n, 2n, 30n);
  grant(state, 0, 108n, 1n, 1n);
  grant(state, 5, 71n, 5n, 10n, 'opponent_center');
  grant(state, 1, 44n, 0n, 0n, 'center');
  assert.deepEqual([11, 4, 21, 56, 1008].map(st => state.projectedStatusGrade(0, st)), [5n, 7n, 10n, 1n, 0n]);
  for (const st of [11, 4, 21, 56]) {
    assert.deepEqual(state.projectEffects(0).find(e => e.StatusType === st)?.StatusReasons.at(-1), { CardIndex: 2, SkillIndex: 1 });
  }
  state.tickEndOfChart();
  state.tickEndOfChart();
  assert.equal(state.projectedStatusGrade(0, 11), 4n);
  state.tickEndOfChart();
  state.tickEndOfChart();
  assert.equal(state.projectedStatusGrade(0, 11), 3n);
  for (let i = 0; i < 4; i++) state.tickEndOfChart();
  assert.equal(state.hasProjectedStatus(0, 11), false);
});

test('inverting the A/SP lock reduces only holder cooldowns once, using its longest remaining source', () => {
  const state = matchState();
  grant(state, 5, 29n, 0n, 0n, 'opponent_center');
  grant(state, 6, 29n, 0n, 0n, 'opponent_center', { Description: '[3ビート]' });
  grant(state, 1, 29n, 0n, 0n);
  state.tickEndOfChart();
  const skill = (ct: bigint) => newSoloSkillRuntime({ status: newOpeningSkillStatus({ CoolTime: ct, RemainCount: 2n }) });
  state.skills[0] = [12n, 2n, 0n].map(skill);
  state.skills[1] = [skill(9n)];
  state.liveBonus[0] = [skill(8n)];
  for (let i = 0; i < 2; i++) {
    grant(state, 2, 44n, 0n, 0n, 'center');
    assert.equal(state.hasProjectedStatus(0, 1004), false);
    assert.equal(state.hasProjectedStatus(1, 1004), true);
    assert.deepEqual(state.skills[0].map(s => [s.status.CoolTime, s.status.RemainCount]), [[5n, 2n], [0n, 2n], [0n, 2n]]);
    assert.deepEqual([state.skills[1][0].status.CoolTime, state.liveBonus[0][0].status.CoolTime], [9n, 8n]);
  }
});

test('inversion clears the passive lock, retains stealth and converts each attribute source for its remaining duration', () => {
  const state = matchState();
  grant(state, 5, 28n, 7n, 10n, 'self', {}, 3);
  grant(state, 0, 74n, 0n, 0n, 'opponent_center');
  grant(state, 0, 105n, 1n, 10n, 'opponent_center');
  for (const [caster, grade, duration] of [[0, 3n, 2], [1, 5n, 5]] as const) {
    grant(state, caster, 31n, grade, 20n, 'opponent_center', { Description: `[${duration}ビート]` });
  }
  state.skills[5] = [newSoloSkillRuntime({ status: newOpeningSkillStatus({ CoolTime: 11n, RemainCount: 2n }) })];
  grant(state, 6, 44n, 0n, 0n, 'center');
  const stealth = state.projectEffects(5).find(e => e.StatusType === 1006)!;
  assert.deepEqual([stealth.Grade, stealth.RemainingCharts, stealth.StatusReasons], [7n, 8, [{ CardIndex: 6, SkillIndex: 3 }]]);
  assert.equal(state.hasProjectedStatus(5, 1009), false);
  assert.equal(state.hasProjectedStatus(5, 1010), true);
  assert.equal(state.hasProjectedStatus(5, 11), false);
  assert.equal(state.skills[5][0].status.CoolTime, 11n);
  for (const grade of [8n, 8n, 5n, 5n, 5n, 0n]) {
    assert.equal(state.hasProjectedStatus(5, 1002), false);
    assert.equal(state.projectedStatusGrade(5, 2), grade);
    state.tickEndOfChart();
  }
});

test('restriction inversion uses the released maximum and splits the effective bonus by source lifetime', () => {
  const state = matchState();
  grant(state, 5, 76n, 10n, 10n, 'self', { Description: '[12ビート]' });
  grant(state, 5, 84n, 5n, 5n, 'self', { Description: '[2ビート]' });
  grant(state, 5, 13n, 2n, 20n);
  grant(state, 5, 13n, 1n, 20n, 'self', { LimitBreakMaxGrade: 30n });
  grant(state, 0, 71n, 4n, 10n, 'opponent_center', { Description: '[3ビート]' });
  grant(state, 1, 71n, 8n, 10n, 'opponent_center', { Description: '[7ビート]' });
  assert.equal(state.projectedStatusGrade(5, 35), 3n);
  grant(state, 6, 44n, 0n, 0n, 'center', {}, 2);
  const bonuses = () => state.active[5].filter(e => e.effect.StatusType === 1 && e.sourceCard === 7 && e.sourceSkill === 2)
    .map(e => [e.effect.Grade, e.effect.RemainingCharts]);
  assert.deepEqual(bonuses(), [[12n, 7], [3n, 3]]);
  assert.equal(state.projectedStatusGrade(5, 1), 18n);
  for (let i = 0; i < 3; i++) state.tickEndOfChart();
  assert.deepEqual(bonuses(), [[12n, 4]]);
  assert.equal(state.projectedStatusGrade(5, 1), 15n);
  assert.equal(state.projectedStatusGrade(5, 35), 2n);
  for (let i = 0; i < 4; i++) state.tickEndOfChart();
  assert.equal(state.projectedStatusGrade(5, 1), 3n);
});

test('overlapping full restrictions keep both source timers and invert for half the cap once', () => {
  for (const [first, second] of [[3, 6], [7, 3]]) {
    for (const invert of [false, true]) {
      const state = matchState();
      grant(state, 5, 13n, 18n, 20n, 'self', { Description: '[10ビート]', LimitBreakMaxGrade: 30n });
      grant(state, 5, 76n, 5n, 10n, 'self', { Description: '[10ビート]' });
      grant(state, 0, 71n, 10n, 10n, 'opponent_center', { Description: `[${first}ビート]` });
      state.tickEndOfChart();
      grant(state, 1, 71n, 10n, 10n, 'opponent_center', { Description: `[${second}ビート]` });
      if (invert) grant(state, 6, 44n, 0n, 0n, 'center');
      for (let tick = 0; tick < Math.max(first - 1, second); tick++) {
        if (invert) {
          const bonus = state.active[5].filter(e => e.effect.StatusType === 1 && e.sourceCard === 7);
          assert.deepEqual(bonus.map(e => e.effect.Grade), [13n]);
          assert.equal(state.hasProjectedStatus(5, 1008), false);
        } else {
          const limit = state.projectEffects(5).find(e => e.StatusType === 1008)!;
          const sources = [first - 1, second].flatMap((remaining, i) => remaining > tick ? [i + 1] : []);
          assert.deepEqual(limit.StatusReasons.map(r => r.CardIndex), sources);
          assert.equal(limit.Value, 500n);
          assert.equal(state.projectedStatusGrade(5, 1), 13n);
        }
        state.tickEndOfChart();
      }
      assert.equal(state.hasProjectedStatus(5, 1008), false);
      assert.equal(state.projectedStatusGrade(5, 1), 18n);
    }
  }
});

test('eligible photo grades survive the effective Battle cap', () => {
  for (const [base, restricted, released] of [[5n, 7n, 7n], [9n, 10n, 11n], [12n, 10n, 14n]]) {
    const state = matchState();
    state.cards[0].StrengthModifiers.push({ EffectType: 27n, StatusEffectType: 2, Value: 1n });
    state.cards[1].StrengthModifiers.push({ EffectType: 29n, StatusEffectType: 2, Value: 1n });
    grant(state, 5, 71n, 10n, 10n, 'opponent_center', { Description: '[1ビート]' });
    grant(state, 1, 14n, base, 20n, 'center');
    assert.equal(state.projectedStatusGrade(0, 2), restricted);
    state.tickEndOfChart();
    assert.equal(state.projectedStatusGrade(0, 2), released);
  }
});

test('duration extensions cross 999, reject int32 overflow, and leave special buff grades intact', () => {
  const state = matchState(5);
  state.cards[0].StrengthModifiers.push({ EffectType: 30n, StatusEffectType: 2, Value: 3n });
  grant(state, 0, 14n, 2n, 20n, 'self', { Description: '' });
  grant(state, 0, 25n, 0n, 0n, 'self', { ID: 'ef-strength_effect_count_increase-16-target-self' });
  assert.equal(state.projectEffects(0)[0].RemainingCharts, 1018);
  state.cards[0].StrengthModifiers.push({ EffectType: 27n, StatusEffectType: 46, Value: 5n });
  grant(state, 0, 95n, 3n, 0n);
  assert.equal(state.projectedStatusGrade(0, 46), 3n);
  state.cards[0].StrengthModifiers.push({ EffectType: 28n, StatusEffectType: 2, Value: 2147483647n });
  assert.throws(() => grant(state, 0, 14n, 2n, 20n), /exceeds int32/);
});

test('Battle score seats redistribute the capped pool while fan-share skills use physical seats', () => {
  const state = matchState();
  state.master.AudienceAdv = [0n, 10n, 50n, 60n, 70n].map(seats =>
    newSkillScoreAdvantage({ ID: 'attendance', AudienceAmount: seats, AdvantagePermille: 1000n + seats }));
  state.cardAudiences = [10n, 10n, 10n, 10n, 10n, 70n, 70n, 70n, 70n, 70n];
  state.initBattleScoreSeats(400n);
  assert.deepEqual(state.audienceFactor(5, 400n), [1050n, 0n]);
  const [physical, weight] = state.audienceWeightsAndDirectBonus(5, 400n);
  assert.deepEqual([physical[5], weight], [70000n, 400000n]);
  grant(state, 5, 21n, 10n, 10n);
  assert.deepEqual(state.audienceFactor(5, 400n), [1070n, 50n]);
  assert.deepEqual(state.audienceFactor(6, 400n), [1010n, 0n]);
});

test('Battle audience inputs distinguish zero from omission and special cards use the account-wide average', () => {
  const state = matchState();
  state.master.Characters = new Map([['one', 1n], ['two', 1n], ['special', 3n], ['guest', 4n]]);
  state.master.Setting.LiveLightFanAmountWeightPermil = 1000n;
  const rows = [{ characterId: 'one', lightFanAmount: 50, audienceCandidateAmount: 0 },
    { characterId: 'two', lightFanAmount: 20 }, { characterId: 'special', lightFanAmount: 500 }];
  const candidates = buildBattlePlayerScoreCandidates(rows.map(r => decodeRecord<UserCharacter>('UserCharacter', r)), state.master);
  assert.deepEqual([...candidates], [['one', 0n], ['special', 35n], ['guest', 35n]]);
  for (const value of [[], [1], Array(11).fill(0)]) {
    assert.throws(() => decodeRecord('BattleLiveInput', { card_candidates: value }), /ten entries/);
  }
  const card = decodeRecord<SoloCardInput>('SoloCardInput', { score_audience_candidate: '0' });
  assert.equal(card.ScoreAudienceCandidate, 0n);
  assert.equal(encodeRecord('SoloCardInput', card).score_audience_candidate, '0');
  assert.equal(decodeRecord<SoloCardInput>('SoloCardInput', {}).ScoreAudienceCandidate, undefined);
});
