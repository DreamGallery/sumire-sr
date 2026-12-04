import assert from 'node:assert/strict';
import test from 'node:test';
import {
  newOpeningEfficacy, newOpeningStatusEffect, newOpeningTarget, newSoloCardInput, newSoloContribution,
  newSoloMasterTables, newSoloQuest, newSoloTriggerContext, newTransitionMusicChart,
} from './records.ts';
import { SoloState } from './soloState.ts';
import {
  computeSoloStatusValue, derivePrestartBeatRatePermille, parseBattleEfficacy, parseSoloEfficacy, prepareMaster,
  soloCatOpponentNoop, soloCatStatus,
} from './master.ts';
import { selectSoloTargetSlots } from './targets.ts';
import { computeCardParameter, computeDeckParameter } from './parameters.ts';

test('effect duration and target come from the master fields', () => {
  const master = newSoloMasterTables();
  const target = newOpeningTarget({ ID: 'target-self', Type: 1n });
  master.Targets.set(target.ID, target);
  const effect = newOpeningEfficacy({
    ID: 'ef-example-target-center-36-02', Type: 14n, SkillTargetID: target.ID, Description: 'example[36ビート]',
  });
  const parsed = parseSoloEfficacy(effect, master);
  assert.equal(parsed.category, soloCatStatus);
  assert.equal(parsed.target, target);
  assert.equal(parsed.duration, 36);

  const opponent = newOpeningTarget({ ID: 'target-opponent_center', Type: 22n, IsOpponent: true });
  master.Targets.set(opponent.ID, opponent);
  effect.SkillTargetID = opponent.ID;
  assert.equal(parseSoloEfficacy(effect, master).category, soloCatOpponentNoop);
  assert.equal(parseBattleEfficacy(effect, master).category, soloCatStatus);
  assert.equal(parseSoloEfficacy({ ...effect, Type: 109n }, master).category, soloCatOpponentNoop);
  for (const [type, status] of [[108n, 56], [109n, 57]] as const) {
    assert.equal(parseSoloEfficacy({ ...effect, SkillTargetID: target.ID, Type: type }, master).mech.statusType, status);
  }
});

test('initial targets use the skill conditions even when two opponents have Cover', () => {
  const master = newSoloMasterTables();
  master.Setting.SkillEfficacyTypeWeaknessDownList = [30n];
  prepareMaster(master);
  const cards = Array.from({ length: 10 }, (_, i) => newSoloCardInput({ CardIndex: i + 1, Dance: 20n }));
  const state = new SoloState(master, newSoloQuest(), 0n, cards, true, 1n);
  const roles = Array<bigint>(10).fill(1n);
  const ctx = newSoloTriggerContext({ ActorTeam: 0, ActorSlot: 0, DeckCharacterRoles: roles });
  for (const slot of [5, 7]) {
    state.active[slot].push(newSoloContribution({ effect: newOpeningStatusEffect({ StatusType: 26, RemainingCharts: 2 }) }));
  }
  const opponent = newOpeningTarget({ ID: 'target-opponent_character_type-1-2', Type: 23n, IsOpponent: true });
  assert.deepEqual(selectSoloTargetSlots(opponent, 0, ctx, state, []), [6, 7]);
  const all = newOpeningTarget({ ID: 'target-opponent_all', Type: 24n, IsOpponent: true });
  assert.deepEqual(selectSoloTargetSlots(all, 0, ctx, state, []), [6, 7, 8, 9, 10]);
  const ranked = newOpeningTarget({ ID: 'target-dance_higher-3', Type: 4n });
  assert.deepEqual(selectSoloTargetSlots(ranked, 0, ctx, state, []), [1, 2, 3]);
});

test('the same song selects the canonical first chart and its verified override', () => {
  const master = newSoloMasterTables();
  const quest = newSoloQuest({ ID: 'stage', MusicID: 'song', MusicChartPatternID: 'chart-002' });
  const beat = newTransitionMusicChart({ Type: 1n });
  master.MusicCharts.set('chart-002', [beat]);
  master.MusicCharts.set('b-001', [beat]);
  master.MusicCharts.set('a-001', [beat, beat]);
  master.Quests.set('b', { ...quest, ID: 'b', MusicChartPatternID: 'b-001' });
  master.Quests.set('a', { ...quest, ID: 'a', MusicChartPatternID: 'a-001' });
  assert.deepEqual(derivePrestartBeatRatePermille(quest, master), [2667n, 'formula']);
  master.MusicBeatRateUnverified.set('song', 'missing reference');
  assert.throws(() => derivePrestartBeatRatePermille(quest, master), /unverified/);
  master.MusicBeatRateOverrides.set('song', 1234n);
  assert.deepEqual(derivePrestartBeatRatePermille(quest, master), [1234n, 'legacy_override']);
});

test('status secondary values and the two parameter rounding rules match the reference', () => {
  const effect = newOpeningStatusEffect({ Grade: 9n, SkillEfficacyType: 21n });
  computeSoloStatusValue(effect, 50n);
  assert.deepEqual([effect.Value, effect.Value2], [450n, 48n]);
  assert.equal(computeCardParameter(5n, 300n, 1800n), 1n);
  assert.equal(computeDeckParameter(9007199254740993n, 1000n, 1n, 1000n), 18014398509481987n);
  assert.throws(() => computeDeckParameter((1n << 63n) - 1n, 0n, 1n, 0n), /exceeds int64/);
});
