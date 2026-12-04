// VENUS race ranking payout against the dev Postgres: daily medals, the total
// stones at the aggregate end, idempotency, zero-clear players and bots.
//
//   npm run test:race
//
// The race is published with bots enabled and a medal id override, so the gift
// payloads prove both the ranking (bots included) and the medal substitution.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before, type TestContext } from 'node:test';
import { and, asc, eq, sql } from 'drizzle-orm';
import '@sumire-sr/protocol/gen/registry.ts';
import { client, db } from '../../db/client.ts';
import { accounts, playerEntities, players } from '../../db/schema.ts';
import { decodeMessage, msgRegistry, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { initEventRegistry, replaceEventSchedule, resetEventRegistryForTests } from '../events/registry.ts';
import { memoryEventStore } from '../events/store.ts';
import { parseRewardRef } from '../../master/reward.ts';
import { deleteTestPlayers, isDatabaseUnreachable } from '../../testing/deleteTestPlayers.ts';
import { raceConfigFor } from './catalog.ts';
import { listRaceRankingRewards } from './master.ts';
import {
  racePayoutField,
  racePayoutMessage,
  rankingRewardFor,
  settleRacePayouts,
  type RacePayoutMarker,
  type RaceRankingRewardRow,
} from './payout.ts';
import { racePlugin } from './plugin.ts';
import { raceRanking } from './ranking.ts';
import { loadRaceState, markRaceInitialLogin, saveRaceState, type RaceState } from './state.ts';
import { parseRacePayoutMarker, takeRaceResultInfos } from './resultInfo.ts';
import { raceRankGradeFor } from './userRaceInfo.ts';
import './index.ts';

const RACE_ID = 'race-24-1028';
const MEDAL_ID = 'item-race_medal-payout-test';
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_DAILY = Date.parse('2026-01-02T15:00:00Z');
const END = Date.parse('2026-01-20T00:00:00Z');
const DAILY_PERIOD_COUNT = 9;
/** The first schedule window, and the one every earlier test settles. */
const WINDOW_ONE = {
  startsAt: '2026-01-01T00:00:00Z',
  endsAt: '2026-01-20T00:00:00Z',
  exchangeEndsAt: '2027-01-02T00:00:00Z',
};
/** A second, already-closed window added by the multi-window test. */
const WINDOW_TWO = {
  startsAt: '2026-02-01T00:00:00Z',
  endsAt: '2026-02-05T00:00:00Z',
  exchangeEndsAt: '2026-03-01T00:00:00Z',
};

let available = false;
const created: { accountId: string; playerId: string }[] = [];
let dailyPlayer!: { accountId: string; playerId: string };
let zeroPlayer!: { accountId: string; playerId: string };
let topPlayer!: { accountId: string; playerId: string };
let lowPlayer!: { accountId: string; playerId: string };

function ready(t: TestContext): boolean {
  if (available) return true;
  t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
  return false;
}

before(async () => {
  try {
    await db.execute(sql`select 1`);
  } catch {
    return;
  }
  const draft = await racePlugin.importFromMaster(RACE_ID);
  const { imported } = await initEventRegistry({
    store: memoryEventStore(),
    drafts: [
      {
        kind: 'race',
        draft: {
          ...draft,
          raceMedalItemId: MEDAL_ID,
          bots: {
            ...draft.bots,
            enabled: true,
            count: 3,
            minPanelsPerDay: 4,
            maxPanelsPerDay: 9,
            names: ['Payout Bot A', 'Payout Bot B', 'Payout Bot C'],
          },
          schedule: WINDOW_ONE,
        },
      },
    ],
  });
  available = imported.includes(RACE_ID) && raceConfigFor(RACE_ID) !== undefined;
});

after(async () => {
  try {
    try {
      await deleteTestPlayers(
        created.map((entry) => entry.playerId),
        created.map((entry) => entry.accountId),
      );
    } catch (error) {
      if (!isDatabaseUnreachable(error)) throw error;
    }
    resetEventRegistryForTests();
  } finally {
    await client.end({ timeout: 5 });
  }
});

async function newPlayer(label: string): Promise<{ accountId: string; playerId: string }> {
  const suffix = randomUUID();
  const accountId = `test-race-payout-${suffix}`;
  const playerId = `test-race-payout-player-${suffix}`;
  await db
    .insert(accounts)
    .values({ id: accountId, displayName: `payout ${suffix.slice(0, 8)}` })
    .onConflictDoNothing();
  await db
    .insert(players)
    .values({ id: playerId, accountId, name: `payout-${label}-${suffix.slice(0, 8)}` })
    .onConflictDoNothing();
  const entry = { accountId, playerId };
  created.push(entry);
  return entry;
}

async function seedCount(playerId: string, totalClearPanelCount: number): Promise<RaceState> {
  const state: RaceState = {
    ...(await loadRaceState(playerId, RACE_ID)),
    totalClearPanelCount,
  };
  markRaceInitialLogin(state);
  await saveRaceState(playerId, RACE_ID, state);
  return state;
}

async function giftsFor(playerId: string): Promise<Decoded[]> {
  const rows = await db
    .select()
    .from(playerEntities)
    .where(and(eq(playerEntities.playerId, playerId), eq(playerEntities.kind, 'Gifts')))
    .orderBy(asc(playerEntities.ordinal));
  const shape = msgRegistry.get('Solis.Common.Proto.Transaction.UserGift');
  assert.ok(shape, 'UserGift message shape is registered');
  return rows.map((row) =>
    decodeMessage(shape!, new Reader(Uint8Array.from(Buffer.from(row.blob, 'base64')))),
  );
}

async function markersFor(playerId: string): Promise<number> {
  const rows = await db
    .select({ id: playerEntities.id })
    .from(playerEntities)
    .where(
      and(
        eq(playerEntities.playerId, playerId),
        eq(playerEntities.kind, racePayoutField(RACE_ID)),
      ),
    );
  return rows.length;
}

async function markersForKey(playerId: string, key: string): Promise<number> {
  const rows = await db
    .select({ id: playerEntities.id })
    .from(playerEntities)
    .where(
      and(
        eq(playerEntities.playerId, playerId),
        eq(playerEntities.kind, racePayoutField(RACE_ID)),
        eq(playerEntities.entityKey, key),
      ),
    );
  return rows.length;
}

async function botRows(kind?: string): Promise<number> {
  const rows = await db
    .select({ id: playerEntities.id })
    .from(playerEntities)
    .where(
      and(
        ...(kind === undefined ? [] : [eq(playerEntities.kind, kind)]),
        sql`${playerEntities.playerId} like 'racebot:%'`,
      ),
    );
  return rows.length;
}

/** The band the master pays `playerId` for `type` at `at`, and its grants. */
async function expectedReward(
  playerId: string,
  count: number,
  type: number,
  at: number,
): Promise<{ rank: number; grants: Awaited<ReturnType<typeof parseRewardRef>> }> {
  const config = raceConfigFor(RACE_ID);
  assert.ok(config, `race ${RACE_ID} is published`);
  const ranking = await raceRanking(RACE_ID, db, at);
  const entry = ranking.find((candidate) => candidate.playerId === playerId);
  assert.ok(entry, `${playerId} is ranked at ${new Date(at).toISOString()}`);
  const gradeId = raceRankGradeFor(config, entry.state!).grade.id;
  const rows = (await listRaceRankingRewards(gradeId)) as unknown as RaceRankingRewardRow[];
  const reward = rankingRewardFor(rows, gradeId, type, entry.rank);
  assert.ok(reward?.RewardId, `${gradeId} has a Type ${type} band for rank ${entry.rank}`);
  return { rank: entry.rank, grants: await parseRewardRef(reward!.RewardId!) };
}

test('a due daily period pays medals with the race medal id', async (t) => {
  if (!ready(t)) return;
  dailyPlayer = await newPlayer('daily');
  await seedCount(dailyPlayer.playerId, 150);
  zeroPlayer = await newPlayer('zero');
  await seedCount(zeroPlayer.playerId, 0);

  const result = await settleRacePayouts(db, RACE_ID, FIRST_DAILY + 1000);
  assert.equal(result.failed, 0, 'no player settlement failed');

  const expected = await expectedReward(dailyPlayer.playerId, 150, 2, FIRST_DAILY);
  const gifts = await giftsFor(dailyPlayer.playerId);
  assert.equal(gifts.length, 1);
  const gift = gifts[0]!;
  assert.equal(String(gift.Message), racePayoutMessage(2, expected.rank));
  assert.equal(String(gift.ResourceId), MEDAL_ID);
  assert.equal(Number(gift.Amount), expected.grants[0]!.amount);
  assert.equal(Number(gift.ResourceType), expected.grants[0]!.resourceType);

  // A player with no cleared panel is not eligible.
  assert.equal((await giftsFor(zeroPlayer.playerId)).length, 0);
  assert.equal(await markersFor(zeroPlayer.playerId), 0);

  // Bots take part in the ranking but never get a marker or a gift.
  const ranking = await raceRanking(RACE_ID, db, FIRST_DAILY);
  assert.ok(ranking.some((entry) => entry.bot !== undefined), 'bots are ranked');
  assert.equal(await botRows(racePayoutField(RACE_ID)), 0);
  assert.equal(await botRows('Gifts'), 0);
});

test('the aggregate end posts one Total gift each with the right amount', async (t) => {
  if (!ready(t)) return;
  const top = await newPlayer('top');
  topPlayer = top;
  await seedCount(top.playerId, 150);
  const low = await newPlayer('low');
  lowPlayer = low;
  await seedCount(low.playerId, 20);

  const result = await settleRacePayouts(db, RACE_ID, END + 5 * DAY_MS);
  assert.equal(result.failed, 0, 'no player settlement failed');

  for (const [player, count] of [
    [top, 150],
    [low, 20],
  ] as const) {
    const gifts = await giftsFor(player.playerId);
    const totals = gifts.filter((gift) =>
      String(gift.Message).startsWith('VENUSレース 総合ランキング報酬'),
    );
    assert.equal(totals.length, 1, 'exactly one Total gift');
    const total = totals[0]!;
    const expected = await expectedReward(player.playerId, count, 1, END);
    assert.equal(String(total.Message), racePayoutMessage(1, expected.rank));
    assert.equal(Number(total.Amount), expected.grants[0]!.amount);
    assert.equal(String(total.ResourceId ?? ''), expected.grants[0]!.resourceId);

    // Every 2-day boundary before the end was paid once, then the total.
    const dailies = gifts.filter((gift) =>
      String(gift.Message).startsWith('VENUSレース デイリーランキング報酬'),
    );
    assert.equal(dailies.length, DAILY_PERIOD_COUNT);
    assert.equal(await markersFor(player.playerId), DAILY_PERIOD_COUNT + 1);
  }

  assert.equal((await giftsFor(zeroPlayer.playerId)).length, 0);
  assert.equal(await markersFor(zeroPlayer.playerId), 0);
  assert.equal(await botRows(racePayoutField(RACE_ID)), 0);
  assert.equal(await botRows('Gifts'), 0);
});

test('settling again posts nothing new', async (t) => {
  if (!ready(t)) return;
  const before = (await giftsFor(topPlayer.playerId)).length;
  const beforeMarkers = await markersFor(topPlayer.playerId);

  const result = await settleRacePayouts(db, RACE_ID, END + 6 * DAY_MS);
  assert.equal(result.failed, 0, 'no player settlement failed');

  assert.equal((await giftsFor(topPlayer.playerId)).length, before);
  assert.equal(await markersFor(topPlayer.playerId), beforeMarkers);
});

/** This player's payout markers of `RACE_ID`, decoded, oldest ordinal first. */
async function markerPayloads(
  playerId: string,
): Promise<{ key: string; marker: RacePayoutMarker | null }[]> {
  const rows = await db
    .select({ blob: playerEntities.blob, entityKey: playerEntities.entityKey })
    .from(playerEntities)
    .where(
      and(
        eq(playerEntities.playerId, playerId),
        eq(playerEntities.kind, racePayoutField(RACE_ID)),
      ),
    )
    .orderBy(asc(playerEntities.ordinal));
  return rows.map((row) => ({ key: row.entityKey, marker: parseRacePayoutMarker(row.blob) }));
}

test('each marker stores the result screen data, served once', async (t) => {
  if (!ready(t)) return;
  const payloads = await markerPayloads(topPlayer.playerId);
  assert.equal(payloads.length, DAILY_PERIOD_COUNT + 1, 'one marker per paid period');
  for (const { marker } of payloads) {
    assert.ok(marker, 'every marker carries a version-1 result');
    assert.equal(marker!.v, 1);
    assert.equal(marker!.shown, false, 'nothing was served yet');
    assert.equal(marker!.score, 150, 'the score is the clear count at the period');
    assert.equal(marker!.rewards.length, 1);
  }

  const dailies = payloads.filter(({ marker }) => marker!.type === 2);
  const totals = payloads.filter(({ marker }) => marker!.type === 1);
  assert.equal(dailies.length, DAILY_PERIOD_COUNT);
  assert.equal(totals.length, 1);

  const firstDaily = dailies[0]!.marker!;
  const expectedDaily = await expectedReward(topPlayer.playerId, 150, 2, FIRST_DAILY);
  assert.equal(firstDaily.rank, expectedDaily.rank);
  assert.equal(firstDaily.rewards[0]!.ResourceType, expectedDaily.grants[0]!.resourceType);
  assert.equal(firstDaily.rewards[0]!.ResourceId, MEDAL_ID);
  assert.equal(firstDaily.rewards[0]!.Amount, expectedDaily.grants[0]!.amount);
  // The first 2-day boundary sits 1.6 days after the midnight start: whole days = 2.
  assert.equal(firstDaily.days, 2);
  assert.equal(firstDaily.name, undefined, 'only the total result carries the race name');
  assert.ok(firstDaily.top3 && firstDaily.top3.length <= 3);
  assert.equal(firstDaily.top3!.length, 3, 'the race has three bots to fill the top 3');
  for (const user of firstDaily.top3!) {
    assert.equal(typeof user.UserId, 'string');
    assert.equal(typeof user.UserName, 'string');
    assert.equal(typeof user.EmblemId, 'string');
    assert.ok(user.Score > 0);
  }
  assert.ok(
    firstDaily.top3!.every((user, index, list) => index === 0 || list[index - 1]!.Score >= user.Score),
    'top 3 is in ranking order',
  );

  const total = totals[0]!.marker!;
  const config = raceConfigFor(RACE_ID);
  assert.ok(config);
  assert.equal(total.name, config.name);
  assert.equal(total.days, undefined);
  assert.equal(total.top3, undefined);
  const expectedTotal = await expectedReward(topPlayer.playerId, 150, 1, END);
  assert.equal(total.rank, expectedTotal.rank);
  assert.equal(total.rewards[0]!.Amount, expectedTotal.grants[0]!.amount);

  // The first read hands every result over and marks the markers shown.
  const first = await takeRaceResultInfos(db, topPlayer.playerId);
  assert.equal(first.total.length, 1);
  assert.equal(first.daily.length, DAILY_PERIOD_COUNT);
  assert.equal(first.total[0]!.__msg, 'Solis.Common.Proto.Api.RaceRewardResultInfo');
  assert.equal(first.total[0]!.Name, config.name);
  assert.equal(first.daily[0]!.__msg, 'Solis.Common.Proto.Api.RaceDailyRewardResultInfo');
  assert.equal(first.daily[0]!.Days, 2);
  assert.equal(first.daily[0]!.RankingUserInfos.length, 3);
  assert.deepEqual(
    (first.daily[0]!.RankingRewards as Decoded[]).map((reward) => reward.ResourceId),
    [MEDAL_ID],
  );

  const second = await takeRaceResultInfos(db, topPlayer.playerId);
  assert.deepEqual(second, { total: [], daily: [] }, 'a result is shown exactly once');
  for (const { marker } of await markerPayloads(topPlayer.playerId)) {
    assert.equal(marker!.shown, true, 'every served marker is marked shown');
  }
});

test('a marker written before results existed (empty blob) is ignored', async (t) => {
  if (!ready(t)) return;
  const legacy = await newPlayer('legacy');
  await db.insert(playerEntities).values({
    id: randomUUID(),
    playerId: legacy.playerId,
    kind: racePayoutField(RACE_ID),
    entityKey: 'daily:2026-01-02T15:00:00.000Z',
    ordinal: 1,
    blob: '',
  });

  assert.deepEqual(
    await takeRaceResultInfos(db, legacy.playerId),
    { total: [], daily: [] },
    'an empty marker yields no result screen',
  );
  const payloads = await markerPayloads(legacy.playerId);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]!.marker, null);
});

test('each closed window pays its Total exactly once when two windows are scheduled', async (t) => {
  if (!ready(t)) return;
  const firstTotal = `total:${new Date(END).toISOString()}`;
  const secondEnd = Date.parse(WINDOW_TWO.endsAt);
  const secondTotal = `total:${new Date(secondEnd).toISOString()}`;
  const eligible = [dailyPlayer, topPlayer, lowPlayer];

  // Adding a second, already-closed start window proves the first window is not
  // dropped by picking only the latest window.
  await replaceEventSchedule(RACE_ID, [WINDOW_ONE, WINDOW_TWO]);
  try {
    const result = await settleRacePayouts(db, RACE_ID, Date.parse('2026-02-10T00:00:00Z'));
    assert.equal(result.failed, 0, 'no player settlement failed');
    for (const player of eligible) {
      assert.equal(
        await markersForKey(player.playerId, firstTotal),
        1,
        'the first window Total is paid exactly once',
      );
      assert.equal(
        await markersForKey(player.playerId, secondTotal),
        1,
        'the second window Total is paid exactly once',
      );
    }
    assert.equal(await markersForKey(zeroPlayer.playerId, secondTotal), 0);

    const again = await settleRacePayouts(db, RACE_ID, Date.parse('2026-02-11T00:00:00Z'));
    assert.equal(again.failed, 0, 'no player settlement failed');
    assert.equal(again.paid, 0, 'a second settle pays nothing');
    for (const player of eligible) {
      assert.equal(await markersForKey(player.playerId, secondTotal), 1);
    }
  } finally {
    await replaceEventSchedule(RACE_ID, [WINDOW_ONE]);
  }
});
