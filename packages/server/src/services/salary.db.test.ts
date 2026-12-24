import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test, type TestContext } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import HOME_ENTER from '@sumire-sr/protocol/gen/Solis_Common_Proto_Api_HomeEnterResponse.ts';
import PAYSLIP from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_Payslip.ts';
import { Reader, decodeMessage, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { GRPC_STATUS, RpcError } from './errors.ts';
import type { RpcContext } from './handlers.ts';

// PROFILE is captured at import time. Select the official profile before loading
// runtime modules so the company-point branch is exercised by the direct command.
process.env.SUMIRE_PROFILE = 'official';

const [{ client, db }, { accounts, players, playerSalary }, { getHandler }, { getCurrency }, playerState, salary, { loadCorpus }, testDb, master, { isSandbox }] =
  await Promise.all([
    import('../db/client.ts'),
    import('../db/schema.ts'),
    import('./handlers.ts'),
    import('./currency.ts'),
    import('./playerState.ts'),
    import('./salary.ts'),
    import('./replay/corpus.ts'),
    import('../testing/deleteTestPlayers.ts'),
    import('../master/index.ts'),
    import('../profile.ts'),
  ]);

const { getSingleton, putElements, putSingleton } = playerState;
const { pendingPayslip, recordAttendance, total } = salary;
const { deleteTestPlayers, isDatabaseUnreachable } = testDb;
const { getCompanySalarySetting, listSalaries } = master;

await import('@sumire-sr/protocol/gen/registry.ts');
const { withPlayerTx } = await import('../db/tx.ts');
const { recordFanEventBest } = await import('./activityFanEventRanking.ts');
await Promise.all([import('./home.ts'), import('./salaryRpc.ts')]);

const JST = (value: string): number => Date.parse(value);
const FIRST_DAY = JST('2026-10-01T12:00:00+09:00');
const SAME_DAY_LATER = JST('2026-10-01T18:00:00+09:00');
const SECOND_DAY = JST('2026-10-15T12:00:00+09:00');
const THIRD_DAY = JST('2026-10-30T12:00:00+09:00');
const MEASUREMENT_END = JST('2026-10-31T00:00:00+09:00');
const PAY_TIME = JST('2026-10-31T12:00:00+09:00');

const accountIds: string[] = [];
const playerIds: string[] = [];
let databaseAvailable = false;
let mastersAvailable = false;

before(async () => {
  try {
    await db.execute(sql`select 1`);
    databaseAvailable = true;
    mastersAvailable = (await listSalaries()).length > 0 && (await getCompanySalarySetting()) !== null;
  } catch {
    databaseAvailable = false;
    mastersAvailable = false;
  }
});

after(async () => {
  try {
    if (databaseAvailable) await deleteTestPlayers(playerIds, accountIds);
  } catch (error) {
    if (!isDatabaseUnreachable(error)) throw error;
  } finally {
    await client.end({ timeout: 5 });
  }
});

function ready(t: TestContext): boolean {
  if (!databaseAvailable) t.skip('PostgreSQL is not reachable');
  else if (!mastersAvailable) t.skip('Salary and CompanySalarySetting masters are not seeded');
  return databaseAvailable && mastersAvailable;
}

async function newPlayer(highestSalary = 0): Promise<{ accountId: string; playerId: string }> {
  const suffix = randomUUID();
  const accountId = `salary-account-${suffix}`;
  const playerId = `salary-player-${suffix}`;
  await db.insert(accounts).values({ id: accountId });
  accountIds.push(accountId);
  playerIds.push(playerId);
  await db.insert(players).values({
    id: playerId,
    accountId,
    name: `Salary ${suffix.slice(0, 8)}`,
    level: 30,
    freeJewel: 100,
    paidJewel: 7,
  });
  await putSingleton(playerId, 'User', {
    __msg: 'Solis.Common.Proto.Transaction.User',
    ManagerLevel: 30,
    HighestSalary: highestSalary,
  });
  return { accountId, playerId };
}

function rpcContext(accountId: string, request: Decoded | null, name: string): RpcContext {
  return {
    name,
    service: '',
    method: name,
    requestShape: '',
    responseShape: '',
    request,
    requestBytes: Buffer.alloc(0),
    fastifyReq: {
      id: 'salary-db-test',
      log: { info() {}, warn() {}, error() {}, debug() {} },
    } as unknown as RpcContext['fastifyReq'],
    auth: { ok: true, claims: { sub: accountId } } as RpcContext['auth'],
  };
}

async function call(name: string, accountId: string, request: Decoded = {}): Promise<Decoded> {
  return (await getHandler(name)(rpcContext(accountId, request, name))) as Decoded;
}

function enableClock(t: TestContext, now: number): void {
  t.mock.timers.enable({ apis: ['Date'], now });
}

async function salaryRow(playerId: string, year = 2026, month = 10) {
  const [row] = await db
    .select()
    .from(playerSalary)
    .where(and(eq(playerSalary.playerId, playerId), eq(playerSalary.yearMonth, year * 100 + month)))
    .limit(1);
  assert.ok(row, `missing salary row for ${year}-${month}`);
  return row;
}

/** Matches a salary rejection carrying the given gRPC status. */
function rejected(status: number, pattern: RegExp): (error: unknown) => true {
  return (error: unknown) => {
    assert.ok(error instanceof RpcError, `expected RpcError, got ${String(error)}`);
    assert.equal(error.grpcStatus, status);
    assert.match(error.message, pattern);
    return true;
  };
}

function payslip(response: Decoded): Decoded {
  assert.ok(response.Payslip, 'response is missing Payslip');
  return response.Payslip as Decoded;
}

function updatedData(response: Decoded): Decoded {
  assert.ok(response.CommonResponse, 'response is missing CommonResponse');
  const common = response.CommonResponse as Decoded;
  assert.ok(common.UpdatedData, 'CommonResponse is missing UpdatedData');
  return common.UpdatedData as Decoded;
}

test('refresh and individually capped fan event hours cross an activity bonus threshold', async t => {
  if (!ready(t)) return;
  const { playerId } = await newPlayer();
  const hour = 3600000;
  await recordAttendance(playerId, FIRST_DAY);
  await withPlayerTx(playerId, async tx => {
    await salary.recordActivity(playerId, FIRST_DAY, FIRST_DAY + 2 * hour, 3, SAME_DAY_LATER, tx);
    for (const maxStep of [1008, 1152, 1296]) {
      const slot = { MaxStep: maxStep, FinishTime: SECOND_DAY + 10 * hour };
      const end = salary.fanEventWorkEnd(SECOND_DAY, slot, 25000);
      await salary.recordActivity(playerId, SECOND_DAY, end, 1, THIRD_DAY, tx);
    }
  });
  const slip = await pendingPayslip(playerId, PAY_TIME);
  assert.equal(slip?.ActivityHours, 30);
  assert.equal(slip?.ActivityBonus, 20);
});

test('fan event bests keep their winning lineup and contribute once to the payslip', async t => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();
  await putSingleton(playerId, 'User', { DivisionId: playerId, ManagerLevel: 30 });
  await recordAttendance(playerId, FIRST_DAY);
  const ranking = (id: string) => call('Activity:GetFanEventRanking', accountId, { ActivityFanEventId: id });
  const record = (id: string, points: number, prefix: string) => withPlayerTx(playerId, tx =>
    recordFanEventBest(playerId, {
      ActivityFanEventId: id,
      Characters: [1, 2, 3].map(i => ({ CharacterId: prefix + i, ActivityPoint: i === 1 ? points - 2 : 1 })),
    }, SAME_DAY_LATER, tx));
  const event = 'act-fan-01';
  assert.equal((await ranking(event)).SelfRank, 0);
  await assert.rejects(ranking('unknown'), /unknown event/);
  assert.equal(await record(event, 3000000, 'a'), true);
  assert.equal(await record(event, 3000000, 'b'), false);
  assert.equal(await record(event, 2000000, 'c'), false);
  const board = await ranking(event);
  assert.equal(board.SelfRank, 1);
  assert.equal(board.SelfScore, 3000000);
  assert.deepEqual(board.RankInfos[0].CharacterIds, ['a1', 'a2', 'a3']);
  assert.equal(await record('act-fan-02', 5000000, 'd'), true);
  const pending = await pendingPayslip(playerId, PAY_TIME);
  assert.equal(Number(pending?.TotalFanEventScore), 8000000);
  assert.equal(pending?.FanEventScoreBonus, 250);
});

test('attendance dedupes JST days, closes at pay time, and pays exactly once', async (t) => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();
  await recordAttendance(playerId, FIRST_DAY);
  await recordAttendance(playerId, SAME_DAY_LATER);
  await recordAttendance(playerId, SECOND_DAY);
  await recordAttendance(playerId, THIRD_DAY);

  const pending = await pendingPayslip(playerId, PAY_TIME);
  assert.ok(pending);
  assert.equal(Number(pending.Year), 2026);
  assert.equal(Number(pending.Month), 10);
  assert.equal(Number(pending.LoginDays), 3);
  const amount = total(pending);
  assert.ok(amount > 0);
  const balanceBefore = await getCurrency(playerId, 'freeJewel');

  enableClock(t, PAY_TIME);
  const response = await call('Salary:Pay', accountId, { Year: 2026, Month: 10 });
  const paid = payslip(response);
  assert.equal(Number(paid.LoginDays), 3);
  assert.equal(total(paid), amount);
  assert.equal(Number(paid.ArchiveCompanyPoint), 0);
  const updated = updatedData(response);
  assert.ok(updated.User, 'UpdatedData is missing User');
  assert.ok(updated.Balance, 'UpdatedData is missing Balance');
  assert.equal(Object.hasOwn(updated, 'Company'), false);
  assert.equal(await getCurrency(playerId, 'freeJewel'), balanceBefore + amount);
  assert.equal(await getCurrency(playerId, 'paidJewel'), 7);

  const row = await salaryRow(playerId);
  assert.equal(row.closedAt, BigInt(MEASUREMENT_END));
  assert.equal(row.paidAt, BigInt(PAY_TIME));

  await assert.rejects(
    call('Salary:Pay', accountId, { Year: 2026, Month: 10 }),
    rejected(GRPC_STATUS.FAILED_PRECONDITION, /already received/),
  );
  assert.equal(await getCurrency(playerId, 'freeJewel'), balanceBefore + amount);
});

test('pay rejects before pay time, a missing month, and month 13', async (t) => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();
  await recordAttendance(playerId, FIRST_DAY);
  const balanceBefore = await getCurrency(playerId, 'freeJewel');

  enableClock(t, JST('2026-10-31T11:59:00+09:00'));
  await assert.rejects(
    call('Salary:Pay', accountId, { Year: 2026, Month: 10 }),
    rejected(GRPC_STATUS.FAILED_PRECONDITION, /payable at 12:00 JST/),
  );

  t.mock.timers.setTime(JST('2026-11-01T00:00:00+09:00'));
  await assert.rejects(
    call('Salary:Pay', accountId, { Year: 2026, Month: 9 }),
    rejected(GRPC_STATUS.FAILED_PRECONDITION, /no attendance was recorded for that month/),
  );
  await assert.rejects(
    call('Salary:Pay', accountId, { Year: 2026, Month: 13 }),
    rejected(GRPC_STATUS.INVALID_ARGUMENT, /invalid salary year\/month/),
  );

  assert.equal((await salaryRow(playerId)).paidAt, 0n);
  assert.equal(await getCurrency(playerId, 'freeJewel'), balanceBefore);
});

test('attendance after the JST measurement end is not counted', async (t) => {
  if (!ready(t)) return;
  const { playerId } = await newPlayer();
  await recordAttendance(playerId, JST('2026-10-30T23:59:00+09:00'));
  await recordAttendance(playerId, JST('2026-10-31T00:30:00+09:00'));

  const pending = await pendingPayslip(playerId, PAY_TIME);
  assert.ok(pending);
  assert.equal(Number(pending.LoginDays), 1);
  const row = await salaryRow(playerId);
  assert.equal(Number(decodeMessage(PAYSLIP, new Reader(Uint8Array.from(row.payslip))).LoginDays), 1);
  const rows = await db.select({ id: playerSalary.playerId }).from(playerSalary).where(eq(playerSalary.playerId, playerId));
  assert.equal(rows.length, 1);
});

test('unlocked official company points use the 500-permil salary setting', async (t) => {
  if (!ready(t)) return;
  assert.equal(isSandbox(), false);
  const { accountId, playerId } = await newPlayer();
  await putSingleton(playerId, 'Company', {
    __msg: 'Solis.Common.Proto.Transaction.Company',
    SalaryPoint: 100,
  });
  await putElements(playerId, 'Areas', [{
    __msg: 'Solis.Common.Proto.Transaction.UserArea',
    AreaId: 'area-main-013',
    ClearQuestCount: 9999,
  }]);
  await recordAttendance(playerId, FIRST_DAY);

  const pending = await pendingPayslip(playerId, PAY_TIME);
  assert.ok(pending);
  const expected = BigInt(total(pending)) * 500n / 1000n;
  assert.ok(expected > 0n);

  enableClock(t, PAY_TIME);
  const response = await call('Salary:Pay', accountId, { Year: 2026, Month: 10 });
  assert.equal(Number(payslip(response).ArchiveCompanyPoint), Number(expected));
  assert.equal(Object.hasOwn(updatedData(response), 'Company'), false);
  const company = await getSingleton(playerId, 'Company');
  assert.ok(company);
  assert.equal(BigInt(company.SalaryPoint), 100n + expected);
});

test('HighestSalary increases only for a larger payout', async (t) => {
  if (!ready(t)) return;
  const high = await newPlayer();
  const low = await newPlayer();
  await recordAttendance(high.playerId, FIRST_DAY);
  await recordAttendance(low.playerId, FIRST_DAY);

  const highPending = await pendingPayslip(high.playerId, PAY_TIME);
  const lowPending = await pendingPayslip(low.playerId, PAY_TIME);
  assert.ok(highPending && lowPending);
  const amount = total(highPending);
  assert.equal(total(lowPending), amount);
  const largerRecord = amount + 1;
  await putSingleton(high.playerId, 'User', {
    __msg: 'Solis.Common.Proto.Transaction.User',
    ManagerLevel: 30,
    HighestSalary: largerRecord,
  });

  enableClock(t, PAY_TIME);
  await call('Salary:Pay', high.accountId, { Year: 2026, Month: 10 });
  await call('Salary:Pay', low.accountId, { Year: 2026, Month: 10 });

  const highUser = await getSingleton(high.playerId, 'User');
  const lowUser = await getSingleton(low.playerId, 'User');
  assert.ok(highUser && lowUser);
  assert.equal(highUser.HighestSalary, largerRecord);
  assert.equal(lowUser.HighestSalary, amount);
});

test('Salary:GetPayslip returns only the requested closed month', async (t) => {
  if (!ready(t)) return;
  const { accountId, playerId } = await newPlayer();
  await recordAttendance(playerId, FIRST_DAY);
  enableClock(t, PAY_TIME);
  await call('Salary:Pay', accountId, { Year: 2026, Month: 10 });

  t.mock.timers.setTime(JST('2026-11-01T00:00:00+09:00'));
  const response = await call('Salary:GetPayslip', accountId, { YearMonths: [202610, 202609] });
  assert.ok(response.CommonResponse, 'Salary:GetPayslip is missing CommonResponse');
  const payslips = response.Payslips as Decoded[];
  assert.equal(payslips.length, 1);
  assert.equal(Number(payslips[0].Year), 2026);
  assert.equal(Number(payslips[0].Month), 10);
  assert.equal(Number(payslips[0].LoginDays), 1);
  assert.equal((await salaryRow(playerId)).paidAt, BigInt(PAY_TIME));
});

test('Home:Login and Home:Enter use the same salary attendance rules', async (t) => {
  if (!ready(t)) return;
  const { accountId } = await newPlayer();
  await loadCorpus();

  enableClock(t, FIRST_DAY);
  await call('Home:Login', accountId);
  t.mock.timers.setTime(SAME_DAY_LATER);
  await call('Home:Login', accountId);
  t.mock.timers.setTime(SECOND_DAY);
  await call('Home:Login', accountId);
  t.mock.timers.setTime(THIRD_DAY);
  await call('Home:Login', accountId);

  t.mock.timers.setTime(PAY_TIME);
  const bytes = await call('Home:Enter', accountId) as unknown as Buffer;
  const home = decodeMessage(HOME_ENTER, new Reader(bytes));
  assert.ok(home.Payslip, 'Home:Enter is missing Payslip');
  assert.equal(Number(home.Payslip.LoginDays), 3);
});
