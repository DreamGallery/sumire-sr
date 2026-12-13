import assert from 'node:assert/strict';
import test from 'node:test';
import type { Executor } from '../db/tx.ts';
import PAYSLIP from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_Payslip.ts';
import { type Decoded, Writer, encodeMessage } from '@sumire-sr/protocol/runtime/proto.ts';
import {
  calculate,
  closeMeasurements,
  companyPoints,
  measurementEnd,
  newState,
  payTime,
  recordActivity,
  total,
  totalFanEventScore,
} from './salary.ts';
import { encodeJsonSingletonBlob } from './playerState.ts';

test('salary sums the best score per fan event with checked int64 arithmetic', () => {
  assert.equal(totalFanEventScore(null), 0n);
  const best = { BestScore: '9007199254740993' };
  assert.equal(totalFanEventScore({ first: best, second: { BestScore: 7 } }), 9007199254741000n);
  for (const scores of [[-1], [100, '-1'], ['9223372036854775807', 1]]) {
    assert.throws(() => totalFanEventScore(scores.map(BestScore => ({ BestScore }))),
      { message: 'salary fan event score overflows' });
  }
});

function rowsExecutor(rows: unknown[]): Executor {
  const select = () => {
    const query = {
      from: () => query,
      where: () => query,
      limit: async () => rows,
      then: (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return query;
  };
  return { select } as unknown as Executor;
}

const salaryRules = [{ Type: 1, Threshold: 30, Amount: 15 }];
const companySetting = {
  Id: 'company_salary_setting',
  CalcActivateYear: 2024,
  CalcActivateMonth: 7,
  FunctionUnlockConditionId: 'cd-function_lock-company',
  PointCoefficientPermil: 500,
};

function payslip(fields: Partial<Decoded>): Decoded {
  return { __msg: 'Solis.Common.Proto.Transaction.Payslip', ...fields };
}

test('fan event payslip uses the highest eligible tier at the exact threshold', async () => {
  const exec = rowsExecutor([
    { Type: 6, Threshold: 8000000, Amount: 250 },
    { Type: 6, Threshold: 7500000, Amount: 245 },
  ]);
  for (const [second, expected] of [[4999999, 245], [5000000, 250], [5000001, 250]]) {
    const scores = { first: { BestScore: 3000000 }, second: { BestScore: second } };
    const value = payslip({ TotalFanEventScore: totalFanEventScore(scores) });
    await calculate(value, exec);
    assert.equal(value.TotalFanEventScore, BigInt(3000000 + second));
    assert.equal(value.FanEventScoreBonus, expected);
  }
});

test('calculate pays two daily basic salaries at manager level 35', async () => {
  const value = payslip({ ManagerLevel: 35, LoginDays: 2 });
  await calculate(value, rowsExecutor(salaryRules));
  assert.equal(value.BasicSalary, 30);
});

test('calculate treats a missing master Amount as zero', async () => {
  const value = payslip({ ManagerLevel: 35, LoginDays: 2 });
  await calculate(value, rowsExecutor([{ Type: 1, Threshold: 0, Amount: null }]));
  assert.equal(value.BasicSalary, 0);
});

test('recordActivity rejects invalid participant counts before writing any hours', async () => {
  for (const count of [0, -1]) {
    await assert.rejects(recordActivity('player-1', 1000, 2000, count, 3000, rowsExecutor([])), /salary activity time overflows/);
  }
});

test('month end skips empty runs and caps active work per character at the cutoff', async () => {
  const state = newState(Date.UTC(2026, 10, 1));
  state.payslip.LoginTimes = [Date.UTC(2026, 10, 1)];
  state.payslip.LoginDays = 1;
  const writer = new Writer();
  encodeMessage(PAYSLIP, state.payslip, writer);
  const salaryRow = {
    id: 1,
    playerId: 'player-1',
    yearMonth: state.yearMonth,
    payslip: Buffer.from(writer.toBytes()),
    paidAt: 0n,
    closedAt: 0n,
    activityMillis: 0n,
    initialCharacterFans: {},
  };
  const promotionRow = {
    blob: encodeJsonSingletonBlob({
      __msg: 'server.ActivityPromotion',
      Run: {
        StartTime: Date.UTC(2026, 10, 1),
        FinishTime: Date.UTC(2026, 10, 1, 1),
        Characters: [],
      },
    }),
  };
  const results = [[salaryRow], [promotionRow], [], [], salaryRules];
  const writes: Record<string, unknown>[] = [];
  const exec = {
    select() {
      const rows = results.shift() ?? [];
      const query = {
        from: () => query,
        where: () => query,
        orderBy: () => query,
        limit: async () => rows,
        then: (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve(rows).then(resolve, reject),
      };
      return query;
    },
    insert() {
      return {
        values: (values: Record<string, unknown>) => {
          writes.push(values);
          return { onConflictDoUpdate: () => ({ execute: async () => undefined }) };
        },
      };
    },
  } as unknown as Executor;

  await closeMeasurements('player-1', measurementEnd(2026, 11), exec);

  assert.equal(writes.length, 1);
  assert.equal(writes[0].activityMillis, 0n);

  // A refresh in progress contributes only the part before the cutoff.
  const cutoff = measurementEnd(2026, 11).getTime();
  const refreshRow = {
    blob: encodeJsonSingletonBlob({
      StartTime: cutoff - 3600000, FinishTime: cutoff + 3600000, Characters: [{}, {}, {}],
    }),
  };
  results.push([salaryRow], [], [refreshRow], [], salaryRules);
  await closeMeasurements('player-1', cutoff, exec);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].activityMillis, 10800000n);

  // The first idol reaches the step limit in 30 minutes. The other two
  // work until the cutoff even if their scheduled end is later.
  const fanRow = {
    blob: encodeJsonSingletonBlob({
      BackgroundMillis: 25000,
      Progress: {
        StartTime: cutoff - 3600000,
        Characters: [
          { MaxStep: 72, FinishTime: cutoff },
          { MaxStep: 144, FinishTime: cutoff },
          { MaxStep: 156, FinishTime: cutoff + 300000 },
        ],
      },
    }),
  };
  results.push([salaryRow], [], [], [fanRow], salaryRules);
  await closeMeasurements('player-1', cutoff, exec);
  assert.equal(writes.length, 3);
  assert.equal(writes[2].activityMillis, 9000000n);
});

test('total and companyPoints use all captured salary bonuses', async () => {
  const value = payslip({
    BasicSalary: 2610,
    ActivityBonus: 300,
    GvgHighestPointBonus: 0,
    CardLevelBonus: 980,
    FanAmountBonus: 700,
    FanEventScoreBonus: 250,
    ContestScoreBonus: 1000,
    HierarchyGradeBonus: 500,
    Year: 2026,
    Month: 11,
  });
  assert.equal(total(value), 6340);
  const company = await companyPoints(value, rowsExecutor([companySetting]));
  assert.equal(company.amount, 3170);
  assert.deepEqual(company.setting, companySetting);
});

test('total and companyPoints handle a basic-salary-only payslip', async () => {
  const value = payslip({ BasicSalary: 30, CardLevelBonus: 50, Year: 2026, Month: 11 });
  assert.equal(total(value), 80);
  const company = await companyPoints(value, rowsExecutor([companySetting]));
  assert.equal(company.amount, 40);
});

test('companyPoints returns zero before the activation month', async () => {
  const value = payslip({ BasicSalary: 30, CardLevelBonus: 50, Year: 2024, Month: 6 });
  const company = await companyPoints(value, rowsExecutor([companySetting]));
  assert.equal(company.amount, 0);
});

test('measurementEnd and payTime use fixed JST boundaries', () => {
  assert.equal(measurementEnd(2026, 11).toISOString(), '2026-11-29T15:00:00.000Z');
  assert.equal(payTime(2026, 11).toISOString(), '2026-11-30T03:00:00.000Z');
});

test('measurementEnd includes February 29 in a leap year', () => {
  assert.equal(measurementEnd(2024, 2).toISOString(), '2024-02-28T15:00:00.000Z');
  assert.equal(payTime(2024, 2).toISOString(), '2024-02-29T03:00:00.000Z');
});
