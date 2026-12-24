// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import '@sumire-sr/protocol/gen/registry.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { reconcileFanEventProgress, type FanEventRun } from './fanEvent.ts';
import { activateFanEventEffects, applyFanEventResults, issueFanEventSteps } from './fanEventSteps.ts';

const start = 1_700_000_000_000;
const participants = ['a', 'b', 'c'];
const item = 'item-act_super_mode';

function fixture(): FanEventRun {
  return {
    Progress: {
      StartTime: start, StepConsumptionStamina: 8, CurrentCheerPoint: 0,
      NewSpecialFansCount: 2, SpecialFanCheerPoint: 4,
      Characters: participants.map(CharacterId => ({
        CharacterId, MaxStep: 40, CompletedStep: 0, ActivityPoint: 0, ActivityStamina: 320,
        FinishTime: start + 40 * 10_000,
      })),
    },
    ForegroundMillis: 5000, BackgroundMillis: 10000, FetchStepsSize: 10, RequiredCheerPoint: 100,
    IntermediatePermil: 850, CheerEffectPermil: 100, BasePoints: { a: 100, b: 100, c: 100 },
    SuperModeValue: 500, RewardCoefficientPermyriads: 10000,
    PlannedThrough: { a: 40, b: 40, c: 40 }, SpecialFanSteps: { a: [1, 10, 11], b: [], c: [] },
    CheerEffects: [], SuperModeEffects: [],
  };
}

function batch(step: number, reduction = 0): Decoded[] {
  return participants.map(CharacterId => ({
    CharacterId, StepResults: [{ Step: step, ActivityPoint: 80, ReductionMilliSeconds: reduction }],
  }));
}

test('fan event fetch keeps sparse windows stable and includes the supplied step', () => {
  const run = fixture();
  const first = issueFanEventSteps(run, [0, 0, 0]);
  assert.deepEqual(first.map(entry => entry.CharacterId), participants);
  assert.deepEqual(first[0].Steps.map((s: Decoded) => s.Step), [1, 10]);
  assert.deepEqual(first[1].Steps, []);
  assert.deepEqual(issueFanEventSteps(run, [0, 0, 0]), first);
  const next = issueFanEventSteps(run, [10, 10, 10]);
  assert.deepEqual(next[0].Steps.map((s: Decoded) => s.Step), [10, 11]);
  assert.deepEqual(next[0].Steps[0].Happenings, [{ Type: 2 }]);
  for (const invalid of [[0, 0], [0, -1, 0], [0, 0, 41]]) {
    assert.throws(() => issueFanEventSteps(run, invalid), /invalid step cursors/);
  }
});

test('fetch after the last step returns an empty window for a finished participant', () => {
  const run = fixture();
  run.Progress.Characters[1].CompletedStep = 40;
  const steps = issueFanEventSteps(run, [10, 41, 1]);
  assert.deepEqual(steps[1], { CharacterId: 'b', Steps: [] });
  assert.equal(steps[0].Steps[0].Step, 10);
  assert.throws(() => issueFanEventSteps(run, [10, 42, 1]), /invalid step cursors/);
});

test('foreground steps spend time once and only acknowledge the displayed special fans', () => {
  const run = fixture();
  assert.throws(() => applyFanEventResults(run, batch(1), start + 4999), /not elapsed/);
  const finish = applyFanEventResults(run, batch(1).reverse(), start + 5000);
  assert.equal(finish, start + 395_000);
  assert.equal(run.Progress.CurrentCheerPoint, 4);
  assert.equal(run.Progress.NewSpecialFansCount, 0);
  for (const c of run.Progress.Characters) {
    assert.equal(c.CompletedStep, 1);
    assert.equal(c.ActivityPoint, 80);
    assert.equal(c.LastSavedActivityPoint, 80);
    assert.equal(c.ActivityStamina, 312);
  }
  assert.throws(() => applyFanEventResults(run, batch(1), start + 10_000), /sequential/);
  assert.throws(() => applyFanEventResults(run, batch(2), start + 9999), /not elapsed/);
  assert.equal(applyFanEventResults(run, batch(2), start + 10_000), start + 390_000);
});

test('fan event save rejects invalid participants, unearned reductions and point overflow', () => {
  const run = fixture();
  const results = batch(1);
  const save = (batch: Decoded[]) => applyFanEventResults(run, batch, start + 10_000);
  assert.throws(() => save([results[0], results[0], results[2]]), /one result/);
  assert.throws(() => save([results[0], results[1], { CharacterId: 'd' }]), /unknown character/);
  assert.throws(() => save(batch(1, 1)), /reduction/);
  assert.throws(() => save(batch(1, -1)), /reduction/);
  results[2].StepResults[0].ActivityPoint = -1;
  assert.throws(() => save(results), /point gain/);
  assert.equal(run.Progress.Characters[0].CompletedStep, 0);
  run.Progress.Characters[0].ActivityPoint = 2_147_483_647;
  assert.throws(() => save(batch(1)), /point gain/);
});

test('a single oversized step rejects the entire batch, even below the int32 limit', () => {
  const run = fixture();
  run.BasePoints.c = 79;
  const before = structuredClone(run);
  assert.throws(() => applyFanEventResults(run, batch(1), start + 5000), /exceeds maximum/);
  assert.deepEqual(run, before);
  run.BasePoints.c = 80;
  applyFanEventResults(run, batch(1), start + 5000);
  assert.equal(run.Progress.Characters[2].ActivityPoint, 80);
});

test('perfect taps stack FEVER and cheer only on the issued character and inclusive steps', () => {
  const run = fixture();
  run.SuperModeValue = run.CheerEffectPermil = 4000;
  run.BasePoints.a = 2828;
  run.SuperModeEffects.push({ TargetCharacterId: 'a', StartStep: 2, EndStep: 3 });
  run.CheerEffects.push({ TargetCharacterId: 'a', SupportCharacterId: 'd', StartStep: 3, EndStep: 4 });
  for (const [i, limit] of [2828, 14140, 70700, 14140, 2828].entries()) {
    const now = start + (i + 1) * 5000;
    const results = batch(i + 1);
    results[0].StepResults[0].ActivityPoint = limit + 1;
    assert.throws(() => applyFanEventResults(run, results, now), /exceeds maximum/);
    results[0].StepResults[0].ActivityPoint = limit;
    results[1].StepResults[0].ActivityPoint = 101;
    assert.throws(() => applyFanEventResults(run, results, now), /exceeds maximum/);
    results[1].StepResults[0].ActivityPoint = 100;
    applyFanEventResults(run, results, now);
  }
  assert.equal(run.Progress.Characters[0].ActivityPoint, 104636);
});

test('one FEVER item charges one gauge and offers 25 steps, cheer lasts 20 steps on one target', () => {
  const run = fixture();
  assert.throws(() => activateFanEventEffects(run, '', true, participants), /insufficient cheer/);
  assert.throws(() => activateFanEventEffects(run, 'other', false, []), /FEVER item/);
  activateFanEventEffects(run, item, true, [...participants, 'support']);
  assert.equal(run.Progress.CurrentCheerPoint, 0);
  assert.equal(run.Progress.UsedSuperModeItem, true);
  assert.throws(() => activateFanEventEffects(run, item, false, []), /previously used/);
  assert.equal(run.CheerEffects.length, 1);
  const target = participants.indexOf(run.CheerEffects[0].TargetCharacterId);
  const cheer = issueFanEventSteps(run, [20, 20, 20])[target].Steps;
  assert.deepEqual(cheer[0].Happenings, [{ Type: 1, CharacterId: 'support' }]);
  assert.deepEqual(cheer[1].Happenings, []);
  for (const entry of issueFanEventSteps(run, [25, 25, 25])) {
    assert.equal(entry.Steps.length, 1);
    assert.equal(entry.Steps[0].Step, 25);
    assert.deepEqual(entry.Steps[0].ItemEffects, [{ Type: 1003, Value: 500 }]);
  }
});

test('a FEVER batch uses the effective durations of all taps', () => {
  const run = fixture();
  activateFanEventEffects(run, item, false, []);
  assert.throws(() => applyFanEventResults(run, batch(1, 5001), start + 5000), /reduction/);
  const results = batch(1, 2000);
  for (const c of results) c.StepResults.push({ Step: 2, ActivityPoint: 20, ReductionMilliSeconds: 1000 });
  assert.throws(() => applyFanEventResults(run, results, start + 6999), /not elapsed/);
  assert.equal(applyFanEventResults(run, results, start + 7000), start + 387_000);
  assert.equal(run.Progress.Characters[0].ActivityPoint, 100);
  assert.equal(run.Progress.Characters[0].ActivityStamina, 304);
});

test('background progress after a save shares the issued plan and preserves the tap baseline', () => {
  const run = fixture();
  issueFanEventSteps(run, [1, 1, 1]);
  applyFanEventResults(run, batch(1), start + 5000);
  assert.equal(reconcileFanEventProgress(run, start + 14_999), false);
  assert.equal(reconcileFanEventProgress(run, start + 95_000), true);
  const first = run.Progress.Characters[0];
  assert.equal(first.CompletedStep, 10);
  assert.equal(first.ActivityPoint, 80 + 9 * 85);
  assert.equal(first.LastSavedActivityPoint, 80);
  assert.equal(run.Progress.NewSpecialFansCount, 1);
  assert.equal(run.Progress.CurrentCheerPoint, 8);
  assert.equal(reconcileFanEventProgress(run, start + 95_000), false);
  assert.throws(() => applyFanEventResults(run, batch(11), start + 99_999), /not elapsed/);
  applyFanEventResults(run, batch(11), start + 100_000);
  assert.equal(run.Progress.CurrentCheerPoint, 12);
  assert.equal(run.Progress.NewSpecialFansCount, 0);
});

test('time before the foreground save is not reused as idle time', () => {
  const run = fixture();
  applyFanEventResults(run, batch(1), start + 15000);
  assert.equal(reconcileFanEventProgress(run, start + 24999), false);
  assert.equal(reconcileFanEventProgress(run, start + 27000), true);
  assert.equal(run.Progress.Characters[0].CompletedStep, 2);
  assert.equal(reconcileFanEventProgress(run, start + 35000), true);
  assert.equal(run.Progress.Characters[0].CompletedStep, 3);
  assert.equal(reconcileFanEventProgress(run, start + 395000), true);
  assert.equal(run.Progress.Characters[0].CompletedStep, 40);
});
