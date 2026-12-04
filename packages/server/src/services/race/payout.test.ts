// VENUS race ranking payout: band selection, medal substitution and the
// period list. Pure functions only; see payout.db.test.ts for the DB path.
//
//   node --test src/services/race/payout.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { payoutPeriods, rankingRewardFor, substituteRaceMedals, type RaceRankingRewardRow } from './payout.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function row(type: number, rankFrom: number, rewardId = `rd_${type}_${rankFrom}`): RaceRankingRewardRow {
  return { RankGradeId: 'race_rank_grade-gold', Type: type, RankFrom: rankFrom, RewardId: rewardId };
}

test('rankingRewardFor: rank on a band boundary picks that band', () => {
  const rows = [row(1, 100), row(1, 200), row(1, 300), row(1, 400), row(1, 600)];
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 1)?.RankFrom, 100);
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 100)?.RankFrom, 100);
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 101)?.RankFrom, 200);
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 350)?.RankFrom, 400);
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 400)?.RankFrom, 400);
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 600)?.RankFrom, 600);
});

test('rankingRewardFor: rank past the last band gets the last band', () => {
  const rows = [row(1, 100), row(1, 200), row(1, 300), row(1, 400), row(1, 600)];
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 601)?.RankFrom, 600);
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 1, 100_000)?.RankFrom, 600);
});

test('rankingRewardFor: Type 2 grade without a 400 band uses the next band', () => {
  const rows = [row(2, 100), row(2, 200), row(2, 300), row(2, 600)];
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 2, 350)?.RankFrom, 600);
  // The Type 1 bands never leak into Type 2.
  const mixed = [...rows, row(1, 400)];
  assert.equal(rankingRewardFor(mixed, 'race_rank_grade-gold', 2, 350)?.RankFrom, 600);
});

test('rankingRewardFor: missing grade or type returns null', () => {
  const rows = [row(1, 100)];
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-silver', 1, 1), null);
  assert.equal(rankingRewardFor(rows, 'race_rank_grade-gold', 2, 1), null);
  assert.equal(rankingRewardFor([], 'race_rank_grade-gold', 1, 1), null);
});

test('substituteRaceMedals: race medal replaces every item-race_medal-* grant', () => {
  const grants = [
    { resourceType: 1, resourceId: 'item-race_medal-26-0226', amount: 80000 },
    { resourceType: 2, resourceId: 'item-race_medal-26-0301', amount: 5 },
    { resourceType: 1, resourceId: 'stone', amount: 300 },
  ];
  assert.deepEqual(substituteRaceMedals(grants, 'item-race_medal-26-0401'), [
    { resourceType: 1, resourceId: 'item-race_medal-26-0401', amount: 80000 },
    { resourceType: 2, resourceId: 'item-race_medal-26-0401', amount: 5 },
    { resourceType: 1, resourceId: 'stone', amount: 300 },
  ]);
  // No medal id on the race: keep the master ids.
  assert.deepEqual(substituteRaceMedals(grants, ''), grants);
});

test('payoutPeriods: 7-day race gets 2-day daily periods then the total', () => {
  const start = Date.parse('2026-02-26T15:00:00Z');
  const end = start + 7 * DAY_MS;
  const periods = payoutPeriods({ startTime: start, endTime: end, exchangeEndTime: end + DAY_MS });
  assert.deepEqual(
    periods.map((period) => period.key),
    [
      'daily:2026-02-28T15:00:00.000Z',
      'daily:2026-03-02T15:00:00.000Z',
      'daily:2026-03-04T15:00:00.000Z',
      `total:${new Date(end).toISOString()}`,
    ],
  );
  // The total key carries the window end, so two windows never share it.
  assert.equal(periods.at(-1)?.key, 'total:2026-03-05T15:00:00.000Z');
  assert.deepEqual(
    periods.map((period) => period.time),
    [start + 2 * DAY_MS, start + 4 * DAY_MS, start + 6 * DAY_MS, end],
  );
  assert.deepEqual(
    periods.map((period) => period.type),
    [2, 2, 2, 1],
  );
  const minuteOf = (time: number): number => Math.floor(time / 60_000) * 2;
  assert.deepEqual(
    periods.map((period) => period.ordinal),
    [
      minuteOf(start + 2 * DAY_MS),
      minuteOf(start + 4 * DAY_MS),
      minuteOf(start + 6 * DAY_MS),
      minuteOf(end) + 1,
    ],
  );
});

test('payoutPeriods: two windows ending the same day get different total ordinals', () => {
  const endA = Date.parse('2026-03-05T15:00:00Z');
  const endB = Date.parse('2026-03-05T16:00:00Z');
  const totalOf = (startTime: number, endTime: number) =>
    payoutPeriods({ startTime, endTime, exchangeEndTime: endTime + DAY_MS }).at(-1)!;
  const totalA = totalOf(endA - 3 * DAY_MS, endA);
  const totalB = totalOf(endB - 3 * DAY_MS, endB);
  assert.equal(totalA.type, 1);
  assert.equal(totalB.type, 1);
  assert.notEqual(totalA.ordinal, totalB.ordinal);
  assert.notEqual(totalA.key, totalB.key);
});

test('payoutPeriods: a daily and a total period of the same minute get different ordinals', () => {
  const shared = Date.parse('2026-03-04T15:00:00Z');
  const dailyPeriods = payoutPeriods({
    startTime: Date.parse('2026-03-01T00:00:00Z'),
    endTime: Date.parse('2026-03-05T00:00:00Z'),
    exchangeEndTime: Date.parse('2026-03-06T00:00:00Z'),
  });
  const daily = dailyPeriods.find((period) => period.time === shared);
  assert.ok(daily, 'a daily period closes at the shared minute');
  const total = payoutPeriods({
    startTime: shared - 10 * DAY_MS,
    endTime: shared,
    exchangeEndTime: shared + DAY_MS,
  }).at(-1)!;
  assert.equal(total.time, shared);
  assert.equal(total.type, 1);
  assert.notEqual(daily!.ordinal, total.ordinal);
});
