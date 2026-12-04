// VENUS race result screens: the pure marker/message mappers of resultInfo.ts.
//
//   node --test src/services/race/resultInfo.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { encodeJsonSingletonBlob } from '../playerState.ts';
import {
  applyRaceResultInfosToHome,
  dailyRaceResultInfo,
  parseRacePayoutMarker,
  raceDailyRankingUserInfos,
  raceResultRewards,
  totalRaceResultInfo,
  type RaceResultInfos,
} from './resultInfo.ts';
import type { RacePayoutMarker } from './payout.ts';

function totalMarker(overrides: Partial<RacePayoutMarker> = {}): RacePayoutMarker {
  return {
    v: 1,
    type: 1,
    score: 42,
    rank: 3,
    rewards: [{ ResourceType: 1, ResourceId: 'item-stone', Amount: 300 }],
    name: 'VENUSレース',
    shown: false,
    ...overrides,
  };
}

function dailyMarker(overrides: Partial<RacePayoutMarker> = {}): RacePayoutMarker {
  return {
    v: 1,
    type: 2,
    score: 12,
    rank: 7,
    rewards: [{ ResourceType: 1, ResourceId: 'item-race_medal-x', Amount: 5 }],
    days: 2,
    top3: [
      { UserId: 'user-1', UserName: 'A', Score: 99, EmblemId: 'emblem-1', Rank: 1 },
      { UserId: 'user-2', UserName: 'B', Score: 50, EmblemId: '', Rank: 2 },
      { UserId: 'user-3', UserName: 'C', Score: 10, EmblemId: 'emblem-3', Rank: 3 },
    ],
    shown: false,
    ...overrides,
  };
}

test('raceResultRewards: ResourceId is omitted when empty, kept otherwise', () => {
  assert.deepEqual(
    raceResultRewards([
      { ResourceType: 1, ResourceId: 'item-stone', Amount: 300 },
      { ResourceType: 2, Amount: 7 },
      { ResourceType: 3, ResourceId: '', Amount: 1 },
    ]),
    [
      { __msg: 'Solis.Common.Proto.Transaction.Reward', ResourceType: 1, ResourceId: 'item-stone', Amount: 300 },
      { __msg: 'Solis.Common.Proto.Transaction.Reward', ResourceType: 2, Amount: 7 },
      { __msg: 'Solis.Common.Proto.Transaction.Reward', ResourceType: 3, Amount: 1 },
    ],
  );
});

test('totalRaceResultInfo: Name, Score, Rank and RankingRewards', () => {
  const info = totalRaceResultInfo(
    totalMarker({
      score: 150,
      rank: 2,
      rewards: [{ ResourceType: 1, ResourceId: 'item-stone', Amount: 80000 }],
    }),
  );
  assert.equal(info.__msg, 'Solis.Common.Proto.Api.RaceRewardResultInfo');
  assert.equal(String(info.Name), 'VENUSレース');
  assert.equal(Number(info.Score), 150);
  assert.equal(Number(info.Rank), 2);
  assert.deepEqual(info.RankingRewards, [
    { __msg: 'Solis.Common.Proto.Transaction.Reward', ResourceType: 1, ResourceId: 'item-stone', Amount: 80000 },
  ]);
  // Total results carry no daily fields.
  assert.equal(info.Days, undefined);
  assert.equal(info.RankingUserInfos, undefined);
});

test('raceDailyRankingUserInfos: top 3 keep ranking order and fields', () => {
  const infos = raceDailyRankingUserInfos(dailyMarker().top3 ?? []);
  assert.equal(infos.length, 3);
  assert.deepEqual(
    infos.map((info) => [info.UserId, info.UserName, info.Score, info.EmblemId, info.Rank]),
    [
      ['user-1', 'A', 99, 'emblem-1', 1],
      ['user-2', 'B', 50, '', 2],
      ['user-3', 'C', 10, 'emblem-3', 3],
    ],
  );
  for (const info of infos) {
    assert.equal(info.__msg, 'Solis.Common.Proto.Api.RaceDailyRankingUserInfo');
  }
});

test('dailyRaceResultInfo: Score, Rank, RankingRewards, RankingUserInfos and Days', () => {
  const info = dailyRaceResultInfo(dailyMarker({ days: 4 }));
  assert.equal(info.__msg, 'Solis.Common.Proto.Api.RaceDailyRewardResultInfo');
  assert.equal(Number(info.Score), 12);
  assert.equal(Number(info.Rank), 7);
  assert.equal(Number(info.Days), 4);
  assert.deepEqual(info.RankingRewards, [
    { __msg: 'Solis.Common.Proto.Transaction.Reward', ResourceType: 1, ResourceId: 'item-race_medal-x', Amount: 5 },
  ]);
  assert.deepEqual(
    (info.RankingUserInfos as Array<Record<string, unknown>>).map((user) => user.UserId),
    ['user-1', 'user-2', 'user-3'],
  );
  assert.equal(info.Name, undefined);
});

test('dailyRaceResultInfo: a marker without top3 gets an empty user list', () => {
  const info = dailyRaceResultInfo(dailyMarker({ top3: undefined }));
  assert.deepEqual(info.RankingUserInfos, []);
});

test('parseRacePayoutMarker: empty, foreign and versionless blobs are ignored', () => {
  assert.equal(parseRacePayoutMarker(''), null, 'an empty marker blob is ignored');
  assert.equal(parseRacePayoutMarker('not-json-singleton'), null);
  assert.equal(parseRacePayoutMarker('json:%%%'), null, 'undecodable base64/JSON is ignored');
  assert.equal(parseRacePayoutMarker(encodeJsonSingletonBlob({ v: 2, type: 1 })), null);
  assert.equal(parseRacePayoutMarker(encodeJsonSingletonBlob({ type: 1 })), null);
  assert.equal(parseRacePayoutMarker(encodeJsonSingletonBlob({ v: 1, type: 9 })), null);
});

test('parseRacePayoutMarker: round-trips a stored marker', () => {
  const marker = dailyMarker();
  assert.deepEqual(parseRacePayoutMarker(encodeJsonSingletonBlob(marker)), marker);
});

test('parseRacePayoutMarker: shown: true decodes as shown', () => {
  const parsed = parseRacePayoutMarker(encodeJsonSingletonBlob(totalMarker({ shown: true })));
  assert.equal(parsed?.shown, true);
});

test('applyRaceResultInfosToHome: appends to existing fields, leaves empty ones alone', () => {
  const infos: RaceResultInfos = {
    total: [totalRaceResultInfo(totalMarker())],
    daily: [dailyRaceResultInfo(dailyMarker())],
  };
  const decoded: Decoded = {
    RaceRewardResultInfos: [{ __msg: 'Solis.Common.Proto.Api.RaceRewardResultInfo', Name: 'old' }],
  };
  applyRaceResultInfosToHome(decoded, infos);
  assert.equal((decoded.RaceRewardResultInfos as unknown[]).length, 2);
  assert.equal((decoded.RaceRewardResultInfos as Decoded[])[0]!.Name, 'old');
  assert.equal((decoded.RaceDailyRewardResultInfos as unknown[]).length, 1);

  const untouched: Decoded = {};
  applyRaceResultInfosToHome(untouched, { total: [], daily: [] });
  assert.deepEqual(untouched, {});
});

test('applyRaceResultInfosToHome: the result infos encode in a HomeEnterResponse', async () => {
  // Regression: the result-info schemas must be registered by resultInfo.ts
  // itself, or Home:Enter's encode throws after the markers were taken.
  const { default: HomeEnterResponse } = await import(
    '@sumire-sr/protocol/gen/Solis_Common_Proto_Api_HomeEnterResponse.ts'
  );
  const { decodeMessage, encodeMessage, Reader, Writer } = await import('@sumire-sr/protocol/runtime/proto.ts');
  const body: Decoded = {};
  applyRaceResultInfosToHome(body, {
    total: [totalRaceResultInfo(totalMarker())],
    daily: [dailyRaceResultInfo(dailyMarker())],
  });
  const w = new Writer();
  encodeMessage(HomeEnterResponse, body, w);
  const back = decodeMessage(HomeEnterResponse, new Reader(w.toBytes()));
  assert.equal((back.RaceRewardResultInfos as Decoded[]).length, 1);
  const daily = (back.RaceDailyRewardResultInfos as Decoded[])[0]!;
  assert.ok((daily.RankingUserInfos as Decoded[]).length > 0);
  assert.ok((daily.RankingRewards as Decoded[]).length > 0);
});
