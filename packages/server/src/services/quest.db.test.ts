import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { and, eq, inArray } from 'drizzle-orm';
import '@sumire-sr/protocol/gen/registry.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { client, db } from '../db/client.ts';
import { accounts, playerEntities, players } from '../db/schema.ts';
import { masterArea, masterItem, masterQuest, masterQuestContestRankingSeason } from '../db/masterSchema.ts';
import type { Input } from '../live/input.ts';
import { deleteTestPlayers, isDatabaseUnreachable } from '../testing/deleteTestPlayers.ts';
import { ERROR_ACTION, ERROR_CODE } from './errors.ts';
import { getHandler, type RpcContext } from './handlers.ts';
import { applyGrants } from '../master/reward.ts';
import { getItemAmount, grantItem, spendItem } from './inventory.ts';
import { applyUpdatedData, loadOrSeed, putElements, putSingleton } from './playerState.ts';
import { FAN_EVENT_RANKINGS } from './rankingProjection.ts';
import { rankingPlayers } from './rankingPlayers.ts';
import { contestPlacements } from './questContest.ts';
import { withPlayerTx } from '../db/tx.ts';
import { questStartHandler } from './quest.ts';

after(async () => { await client.end({ timeout: 5 }); });

test('daily and contest starts charge on clear and keep the ranking replay separate from the latest clear', async t => {
  try {
    await client`select 1`;
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }
  const id = 'test-quest-' + randomUUID();
  const daily = id + '-daily';
  const contest = id + '-contest';
  const ticket = 'item-daily_quest_ticket_02';
  const award = id + '-award';
  const [existing] = await db.select().from(masterItem).where(eq(masterItem.Type, 2004));
  const pass = existing?.Id ?? id + '-contest-pass';
  const ctx = (name: string, request: Decoded) => ({
    name, request, auth: { ok: true, claims: { sub: id } }, fastifyReq: { log: { info() {} } },
  } as unknown as RpcContext);
  const read = async (method: string) => {
    const name = 'Quest:' + method;
    return await getHandler(name)(ctx(name, { QuestId: contest, UserId: id })) as Decoded;
  };
  // Use the real cost, progress, reward and replay paths with a deterministic Live.
  const start = (QuestId: string, Score: number | string, UseDailyTicket = false) =>
    questStartHandler(async () => ({
      input: { Cards: new Map() } as Input,
      result: {
        Cleared: Score !== 0,
        UserInfos: [{ UserDeck: { Cards: [{ Index: 1, CardId: id }] }, UserResult: { Score } }],
      },
    }))(ctx('Quest:Start', { QuestId, DeckNumber: 1, PlayCount: 1, UseDailyTicket }));
  // After the monthly salary cutoff, no salary master is needed.
  t.mock.method(Date, 'now', () => Date.parse('2026-12-31T12:00:00+09:00'));
  try {
    await db.insert(accounts).values({ id });
    await db.insert(players).values({ id, accountId: id, name: id });
    await putSingleton(id, 'User', { DivisionId: id });
    if (!existing) await db.insert(masterItem).values({ Id: pass, Type: 2004 });
    await db.insert(masterQuestContestRankingSeason).values({ Id: id, StartTime: 1 });
    await db.insert(masterArea).values([
      { Id: daily, Type: 3, QuestIds: [daily], DailyLimitCount: 1, DailySpecialTicketItemId: ticket },
      { Id: contest, Type: 2, QuestIds: [contest], Order: 2147483647 },
    ]);
    await db.insert(masterQuest).values([
      { Id: daily, AreaId: daily, TicketAmount: 2, ClearScore: 1000 },
      { Id: contest, AreaId: contest, TicketAmount: 1, ClearScore: 1000,
        AchievedRankRewards: [{ HighRank: 1, LowRank: 1, RewardId: 'rd_auto;item;' + award + ';1' }] },
    ]);
    const first = Date.now() + 1000;
    const second = Date.now() + 2000;
    await putElements(id, 'Items', [
      { ItemId: ticket, Amount: 2, ExpiredTime: second },
      { ItemId: ticket, Amount: 1, ExpiredTime: first },
      { ItemId: ticket, Amount: 9, ExpiredTime: Date.now() - 1 },
      { ItemId: pass, Amount: 2 },
    ]);
    const inventory = (await loadOrSeed(id, {})).collections.Items;
    assert.deepEqual(inventory.filter(item => item.ItemId === ticket).map(item => item.ExpiredTime), [first, second]);
    await assert.rejects(start(daily, 1500, true), /FREE/);
    await start(daily, 1500);
    assert.equal(await getItemAmount(id, ticket), 3);
    await assert.rejects(start(daily, 1500), /FREE/);
    await start(daily, 0, true);
    assert.equal(await getItemAmount(id, ticket), 3);
    const paid = await start(daily, 1500, true) as Decoded;
    assert.deepEqual(paid.CommonResponse.UpdatedData.Items.map((item: Decoded) => [item.ExpiredTime, item.Amount]),
      [[first, 0], [second, 1]]);
    await assert.rejects(start(daily, 1500, true), { code: ERROR_CODE.RESOURCE_NOT_ENOUGH });
    assert.equal(await getItemAmount(id, ticket), 1);
    await start(contest, 0);
    assert.equal(await getItemAmount(id, pass), 2);
    const best = '9007199254740993';
    await start(contest, best);
    assert.equal(await getItemAmount(id, pass), 1);
    assert.equal(await getItemAmount(id, award), 1);
    await start(contest, 1500);
    assert.equal(await getItemAmount(id, pass), 0);
    await assert.rejects(start(contest, 2000), {
      code: ERROR_CODE.RESOURCE_NOT_ENOUGH, action: ERROR_ACTION.CONTINUE_DIALOG,
    });
    assert.equal(await getItemAmount(id, award), 1);
    const board = await read('ListContestRanking');
    assert.equal(board.SelfHighestRank, 1);
    assert.equal(board.SelfScore, best);
    assert.equal(board.Ranks[0].IsLiveResultDetailAvailable, true);
    assert.equal((await read('GetRankingLiveResult')).Result.UserInfos[0].UserResult.Score, best);
    assert.equal((await read('GetLatestClearLiveResult')).Result.UserInfos[0].UserResult.Score, 1500);
  } finally {
    await deleteTestPlayers([id], [id]);
    await db.delete(masterQuest).where(inArray(masterQuest.Id, [daily, contest]));
    await db.delete(masterArea).where(inArray(masterArea.Id, [daily, contest]));
    await db.delete(masterQuestContestRankingSeason).where(eq(masterQuestContestRankingSeason.Id, id));
    if (!existing) await db.delete(masterItem).where(eq(masterItem.Id, pass));
  }
});

test('ties use achievement time, then stable IDs, and placements match the saved board', async t => {
  try {
    await client`select 1`;
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }
  const key = 'test-rank-' + randomUUID();
  const ids = ['a', 'b', 'c', 'd'].map(suffix => key + suffix);
  const quest = { QuestId: key, HighestScore: 100, CurrentRankingHighestScore: 100, CurrentRankingSeasonID: key };
  const now = Date.now();
  try {
    await db.insert(masterQuestContestRankingSeason).values({ Id: key, StartTime: now });
    for (const [i, id] of ids.entries()) {
      await db.insert(accounts).values({ id });
      await db.insert(players).values({ id, accountId: id, name: id });
      await putSingleton(id, 'User', { DivisionId: i === 3 ? key + '-other' : key });
      const time = i === 0 ? now + 2 : now + 1;
      await putElements(id, 'Quests', [{
        ...quest, LastClearedTime: time, HighestScoreTime: time, CurrentRankingHighestScoreTime: time,
      }]);
      await putSingleton(id, FAN_EVENT_RANKINGS, { [key]: { BestScore: 100, BestScoreTime: time } });
    }
    for (const kind of ['Quests', 'Tower', FAN_EVENT_RANKINGS] as const) {
      const rows = await rankingPlayers(ids[0], 'test', db, kind, kind === 'Tower' ? [key] : key);
      assert.deepEqual(rows.map(r => r.player.id), [ids[1], ids[2], ids[0]]);
    }
    const place = (score: number) => withPlayerTx(ids[0], tx => contestPlacements(ids[0], {
      ...quest, HighestScoreTime: now + 2, CurrentRankingHighestScoreTime: now + 2,
    }, true, score, now + 3, tx));
    assert.deepEqual(await place(100), { before: 3, after: 3, seasonRank: 3 });
    assert.deepEqual(await place(101), { before: 3, after: 1, seasonRank: 1 });
    // A peer without a season ID counts if their lifetime best is in this season.
    await putElements(ids[1], 'Quests', [{ QuestId: key, HighestScore: 100, HighestScoreTime: now }]);
    assert.equal((await place(100)).seasonRank, 3);
    await putElements(ids[1], 'Quests', [{ QuestId: key, HighestScore: 100, HighestScoreTime: now - 1 }]);
    assert.deepEqual(await place(100), { before: 3, after: 3, seasonRank: 2 });
  } finally {
    await deleteTestPlayers(ids, ids);
    await db.delete(masterQuestContestRankingSeason).where(eq(masterQuestContestRankingSeason.Id, key));
  }
});

test('daily passes merge by JST expiry, survive materialization and spend before undated stock', async t => {
  try {
    await client`select 1`;
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }
  const id = 'test-daily-' + randomUUID();
  const ticket = 'item-daily_quest_ticket_03';
  const special = 'item-daily_quest_ticket_sp-test';
  let now = Date.parse('2026-12-24T23:59:59.999+09:00');
  const first = Date.parse('2027-06-22T23:59:59.999+09:00');
  const second = first + 86_400_000;
  t.mock.method(Date, 'now', () => now);
  const grant = (amount: number) => withPlayerTx(id, tx =>
    applyGrants(id, [{ resourceType: 1, resourceId: ticket, amount }], tx));
  const inventory = async () => (await loadOrSeed(id, {})).collections.Items
    .filter(item => item.ItemId === ticket).map(item => [item.ExpiredTime ?? 0, item.Amount]);
  try {
    await db.insert(accounts).values({ id });
    await db.insert(players).values({ id, accountId: id, name: id });
    const reward = await grant(2);
    // Reproduce a pre-upgrade row whose stored key omitted the encoded expiry.
    await db.update(playerEntities).set({ entityKey: ticket }).where(and(
      eq(playerEntities.playerId, id), eq(playerEntities.kind, 'Items')));
    await applyUpdatedData(id, reward.updated, null);
    const more = await grant(1);
    assert.ok(!more.results[0].IsNew);
    assert.deepEqual([more.results[0].BeforeAmount, more.results[0].AfterAmount], [2, 3]);
    now++;
    await Promise.all([grant(1), grant(2)]);
    await putElements(id, 'Items', [{ ItemId: ticket, Amount: 1 }]);
    assert.deepEqual(await inventory(), [[first, 3], [second, 3], [0, 1]]);
    assert.equal((await grantItem(id, special, 1))?.ExpiredTime, undefined);
    now = first - 1;
    assert.equal(await getItemAmount(id, ticket), 7);
    now = first;
    assert.deepEqual(await inventory(), [[second, 3], [0, 1]]);
    await assert.rejects(spendItem(id, ticket, 5), /insufficient/);
    await assert.rejects(withPlayerTx(id, async tx => {
      await spendItem(id, ticket, 4, tx);
      throw new Error('rollback');
    }), /rollback/);
    assert.equal(await getItemAmount(id, ticket), 4);
    const spent = await withPlayerTx(id, tx => spendItem(id, ticket, 3, tx));
    assert.deepEqual(spent.map(row => [row.ExpiredTime, row.Amount]), [[second, 0]]);
    assert.deepEqual(await inventory(), [[0, 1]]);
    assert.equal(await getItemAmount(id, special), 1);
  } finally {
    await deleteTestPlayers([id], [id]);
  }
});
