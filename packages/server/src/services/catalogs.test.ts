import assert from 'node:assert/strict';
import test from 'node:test';
import { nextExchangeReset } from './catalogs.ts';
import { freshMission, missionExpired, missionPeriod, regularMission } from './missionProgress.ts';
import { compactUpdated, questStartRankPatterns, questStartScoreRank } from './quest.ts';

test('JST day, week and month boundaries are half-open', () => {
  const monday = Date.parse('2026-12-13T15:00:00Z');
  for (const category of [1, 2]) {
    assert.equal(nextExchangeReset(category, monday - 1), monday);
    assert.ok(missionExpired(category, { LastUpdateTime: monday - 1 }, monday));
    assert.equal(missionPeriod(category, monday - 1) + 1, missionPeriod(category, monday));
    assert.equal(missionExpired(category, { LastUpdateTime: monday }, monday), false);
  }
  assert.equal(nextExchangeReset(2, monday), monday + 7 * 86400000);
  const jan = Date.parse('2026-12-31T15:00:00Z');
  assert.equal(nextExchangeReset(3, jan - 1), jan);
  assert.equal(nextExchangeReset(3, jan), Date.parse('2027-01-31T15:00:00Z'));
  assert.equal(nextExchangeReset(4, jan), 0);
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

test('quest settlement retains the latest update in the original slot', () => {
  const compact = compactUpdated({
    Items: [{ ItemId: 'x', Amount: 1 }, { ItemId: 'y', Amount: 3 }, { ItemId: 'x', Amount: 4 }],
    Areas: [{ AreaId: 'a', DailyClearCount: 0 }, { AreaId: 'a', DailyClearCount: 1 }],
  });
  assert.deepEqual(compact.Items, [{ ItemId: 'x', Amount: 4 }, { ItemId: 'y', Amount: 3 }]);
  assert.deepEqual(compact.Areas, [{ AreaId: 'a', DailyClearCount: 1 }]);
});

test('contest S+ brackets increase by song and jump at each fifth step', () => {
  for (const [index, growth] of [400, 200, 70, 40, 20].entries()) {
    const patterns = questStartRankPatterns({ Id: 'qt-area-1-00' + (index + 1), ClearScore: 1000 }, 2);
    assert.equal(patterns.length, 104);
    assert.equal(patterns.find(p => p.Plus === 1)?.ThresholdScore, 1400 + growth);
    const fifth = 1800 + 19 * growth;
    assert.equal(questStartScoreRank(patterns, fifth - 1).plus, 4);
    assert.equal(questStartScoreRank(patterns, fifth).plus, 5);
    assert.equal(questStartScoreRank(patterns, '9007199254740993').plus, 99);
  }
});
