import assert from 'node:assert/strict';
import test from 'node:test';
import { freshMission, missionExpired, missionPeriod, regularMission } from './missionProgress.ts';

test('JST day and week boundaries are half-open', () => {
  const monday = Date.parse('2026-12-13T15:00:00Z');
  for (const category of [1, 2]) {
    assert.ok(missionExpired(category, { LastUpdateTime: monday - 1 }, monday));
    assert.equal(missionPeriod(category, monday - 1) + 1, missionPeriod(category, monday));
    assert.equal(missionExpired(category, { LastUpdateTime: monday }, monday), false);
  }
  const jan = Date.parse('2026-12-31T15:00:00Z');
  assert.equal(missionExpired(3, { LastUpdateTime: monday }, jan), false);
});

test('fresh regular missions take the first positive threshold without rounding', () => {
  const master = { Id: 'synthetic', CategoryType: 1, Progresses: [
    { Threshold: '9007199254740994' }, { Threshold: '9007199254740993' }, { Threshold: 0 },
  ] };
  assert.ok(regularMission(master));
  assert.ok(!regularMission({ ...master, EventMissionId: 'event' }));
  assert.ok(!regularMission({ ...master, CompanyTrustMissionCategoryType: 1 }));
  assert.equal(String(freshMission(master, 1)?.CurrentThreshold), '9007199254740993');
  assert.equal(freshMission({ ...master, Progresses: [] }, 1), undefined);
});
