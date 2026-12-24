import { and, asc, eq } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { playerSalary } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import PAYSLIP from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_Payslip.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { Reader, Writer, decodeMessage, encodeMessage } from '@sumire-sr/protocol/runtime/proto.ts';
import {
  getCompanySalarySetting,
  listSalaries,
} from '../master/index.ts';
import { loadUserHierarchy } from './hierarchy.ts';
import { FAN_EVENT_RANKINGS, FAN_EVENT_RUN, REFRESH_RUN } from './activityCatalog.ts';
import { score64 } from '../live/score64.ts';
import { getSingleton, listElements } from './playerState.ts';

const JST_OFFSET_MILLIS = 9 * 60 * 60 * 1000;
const MAX_INT32 = 2_147_483_647n;
const MAX_INT64 = 9_223_372_036_854_775_807n;
const MILLIS_PER_HOUR = 3_600_000n;

// SalaryDetailType values from src/gen/enums.ts.
const SalaryDetailType = {
  BasicSalary: 1,
  ActivityBonus: 2,
  GvgHighestPointBonus: 3,
  CardLevelBonus: 4,
  FanAmountBonus: 5,
  FanEventScoreBonus: 6,
  ContestScoreBonus: 8,
  HierarchyGradeBonus: 9,
} as const;

type SalaryRule = Awaited<ReturnType<typeof listSalaries>>[number];
type CompanySalarySetting = NonNullable<
  Awaited<ReturnType<typeof getCompanySalarySetting>>
>;

export type SalaryState = {
  yearMonth: number;
  payslip: Decoded;
  paidAt: bigint;
  closedAt: bigint;
  activityMillis: bigint;
  initialCharacterFans: Record<string, number>;
};

type JstDate = {
  year: number;
  month: number;
  day: number;
};

function asMillis(value: Date | number): number {
  return value instanceof Date ? value.getTime() : value;
}

function jstDate(millis: number): JstDate {
  const date = new Date(millis + JST_OFFSET_MILLIS);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function yearMonthOf(millis: number): number {
  const { year, month } = jstDate(millis);
  return year * 100 + month;
}

function monthStart(year: number, month: number): number {
  return Date.UTC(year, month - 1, 1) - JST_OFFSET_MILLIS;
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function loginTimes(payslip: Decoded): number[] {
  return Array.isArray(payslip.LoginTimes) ? payslip.LoginTimes.map(Number) : [];
}

function payslipYearMonth(payslip: Decoded): number {
  return Number(payslip.Year ?? 0) * 100 + Number(payslip.Month ?? 0);
}

function payslipLoginDays(payslip: Decoded): number {
  return Number(payslip.LoginDays ?? 0);
}

function activityHours(millis: bigint): number {
  const hours = Number(millis / MILLIS_PER_HOUR);
  return hours > MAX_INT32 ? Number(MAX_INT32) : hours;
}

export function newState(now: Date | number): SalaryState {
  const millis = asMillis(now);
  const { year, month } = jstDate(millis);
  return {
    yearMonth: year * 100 + month,
    payslip: {
      __msg: PAYSLIP.name,
      Year: year,
      Month: month,
      LoginTimes: [],
    },
    paidAt: 0n,
    closedAt: 0n,
    activityMillis: 0n,
    initialCharacterFans: {},
  };
}

/** 00:00 JST on the month's last calendar day (the final day is excluded). */
export function measurementEnd(year: number, month: number): Date {
  return new Date(Date.UTC(year, month, 0) - JST_OFFSET_MILLIS);
}

export function payTime(year: number, month: number): Date {
  return new Date(measurementEnd(year, month).getTime() + 12 * 60 * 60 * 1000);
}

function stateFromRow(row: typeof playerSalary.$inferSelect): SalaryState {
  const payslip = decodeMessage(
    PAYSLIP,
    new Reader(Uint8Array.from(row.payslip)),
  ) as Decoded;
  return {
    yearMonth: row.yearMonth,
    payslip,
    paidAt: row.paidAt,
    closedAt: row.closedAt,
    activityMillis: row.activityMillis,
    initialCharacterFans: { ...row.initialCharacterFans },
  };
}

async function findSalary(
  playerId: string,
  yearMonth: number,
  exec: Executor,
): Promise<SalaryState | null> {
  const [row] = await exec
    .select()
    .from(playerSalary)
    .where(and(eq(playerSalary.playerId, playerId), eq(playerSalary.yearMonth, yearMonth)))
    .limit(1);
  return row ? stateFromRow(row) : null;
}

async function listSalariesForPlayer(
  playerId: string,
  exec: Executor,
): Promise<SalaryState[]> {
  const rows = await exec
    .select()
    .from(playerSalary)
    .where(eq(playerSalary.playerId, playerId))
    .orderBy(asc(playerSalary.yearMonth));
  return rows.map(stateFromRow);
}

async function findOrNew(
  playerId: string,
  millis: number,
  exec: Executor,
): Promise<SalaryState> {
  return (await findSalary(playerId, yearMonthOf(millis), exec)) ?? newState(millis);
}

async function upsertSalary(
  playerId: string,
  state: SalaryState,
  exec: Executor,
): Promise<void> {
  const monthNumber = state.yearMonth % 100;
  if (monthNumber < 1 || monthNumber > 12) {
    throw new Error('invalid salary state');
  }
  const { year, month } = jstDate(monthStart(
    Math.trunc(state.yearMonth / 100),
    monthNumber,
  ));
  if (
    !playerId ||
    !state.payslip ||
    yearMonthOf(monthStart(year, monthNumber)) !== state.yearMonth ||
    payslipYearMonth(state.payslip) !== state.yearMonth
  ) {
    throw new Error('invalid salary state');
  }

  const writer = new Writer();
  encodeMessage(PAYSLIP, state.payslip, writer);
  const values = {
    playerId,
    yearMonth: state.yearMonth,
    payslip: Buffer.from(writer.toBytes()),
    paidAt: state.paidAt,
    closedAt: state.closedAt,
    activityMillis: state.activityMillis,
    initialCharacterFans: { ...state.initialCharacterFans },
  };
  await exec
    .insert(playerSalary)
    .values(values)
    .onConflictDoUpdate({
      target: [playerSalary.playerId, playerSalary.yearMonth],
      set: {
        payslip: values.payslip,
        paidAt: values.paidAt,
        closedAt: values.closedAt,
        activityMillis: values.activityMillis,
        initialCharacterFans: values.initialCharacterFans,
      },
    })
    .execute();
}

export function totalFanEventScore(rankings: Decoded | null): bigint {
  let total = 0n;
  for (const best of Object.values(rankings ?? {})) {
    let score: bigint;
    try {
      score = score64(best.BestScore);
    } catch (cause) {
      if (!(cause instanceof RangeError)) throw cause;
      throw new Error('salary fan event score overflows', { cause });
    }
    if (total > MAX_INT64 - score) throw new Error('salary fan event score overflows');
    total += score;
  }
  return total;
}

async function snapshot(
  playerId: string,
  state: SalaryState,
  now: number,
  exec: Executor,
): Promise<void> {
  const user = await getSingleton(playerId, 'User', exec);
  if (!user) throw new Error('salary user is missing');
  const cards = await listElements(playerId, 'Cards', exec);
  const characters = await listElements(playerId, 'Characters', exec);
  const hierarchy = await loadUserHierarchy(playerId, exec);
  const year = Math.trunc(state.yearMonth / 100);
  const month = state.yearMonth % 100;
  const elapsedDays = now < measurementEnd(year, month).getTime()
    ? jstDate(now).day
    : lastDayOfMonth(year, month);
  const payslip = state.payslip;

  payslip.ManagerLevel = Number(user.ManagerLevel ?? 0);
  const times = loginTimes(payslip);
  payslip.LoginTimes = times;
  payslip.LoginDays = times.length;
  payslip.AbsenceDays = Math.max(0, elapsedDays - times.length);

  let cardLevel = 0n;
  for (const card of cards) {
    const level = Number(card.Supported ? (card.BaseLevel ?? 0) : (card.Level ?? 0));
    cardLevel += BigInt(Math.max(0, level));
  }
  if (cardLevel > MAX_INT32) throw new Error('salary total card level overflows');
  payslip.TotalCardLevel = Number(cardLevel);

  payslip.TotalFanAmount = 0;
  let fans = 0n;
  let mostGrowth = -1n;
  for (const character of characters) {
    const id = String(character.CharacterId ?? '');
    const characterFans =
      BigInt(character.LightFanAmount ?? 0) +
      BigInt(character.MiddleFanAmount ?? 0) +
      BigInt(character.HeavyFanAmount ?? 0);
    if (characterFans < 0n || fans > MAX_INT64 - characterFans) {
      throw new Error('salary fan count overflows');
    }
    fans += characterFans;
    if (!Object.hasOwn(state.initialCharacterFans, id)) {
      state.initialCharacterFans[id] = Number(characterFans);
    }
    const growth = characterFans - BigInt(state.initialCharacterFans[id] ?? 0);
    const currentId = String(payslip.MostGrownCharacterId ?? '');
    if (growth > mostGrowth || (growth === mostGrowth && id < currentId)) {
      mostGrowth = growth;
      payslip.MostGrownCharacterId = id;
    }
  }
  payslip.TotalFanAmount = fans;

  payslip.TotalFanEventScore = totalFanEventScore(await getSingleton(playerId, FAN_EVENT_RANKINGS, exec));
  // not ported: sumire has no GvgHighestPoint state.
  payslip.GvgHighestPoint = 0;
  // not ported: sumire has no TotalContestScore state.
  payslip.TotalContestScore = 0;
  // Missing hierarchy values follow freshHierarchy() and protobuf decode defaults.
  payslip.HierarchyDetailGradeId = hierarchy.BestDetailGradeId ?? '';
  const fixed = BigInt(hierarchy.CurrentFixedPoint ?? 0);
  const variable = BigInt(hierarchy.CurrentVariablePoint ?? 0);
  if (fixed < 0n || variable < 0n || fixed > MAX_INT64 - variable) {
    throw new Error('salary hierarchy point overflows');
  }
  payslip.HierarchyPoint = fixed + variable;
  payslip.HierarchyRank = 1;
  payslip.ActivityHours = activityHours(state.activityMillis);

  await calculate(state.payslip, exec);
}

export async function calculate(payslip: Decoded, exec: Executor = db): Promise<void> {
  const rules: SalaryRule[] = await listSalaries(exec);
  if (rules.length === 0) throw new Error('salary master rules are missing');

  const metrics = [
    [SalaryDetailType.BasicSalary, 'ManagerLevel', 'BasicSalary'],
    [SalaryDetailType.ActivityBonus, 'ActivityHours', 'ActivityBonus'],
    [SalaryDetailType.GvgHighestPointBonus, 'GvgHighestPoint', 'GvgHighestPointBonus'],
    [SalaryDetailType.CardLevelBonus, 'TotalCardLevel', 'CardLevelBonus'],
    [SalaryDetailType.FanAmountBonus, 'TotalFanAmount', 'FanAmountBonus'],
    [SalaryDetailType.FanEventScoreBonus, 'TotalFanEventScore', 'FanEventScoreBonus'],
    [SalaryDetailType.ContestScoreBonus, 'TotalContestScore', 'ContestScoreBonus'],
    [SalaryDetailType.HierarchyGradeBonus, 'HierarchyPoint', 'HierarchyGradeBonus'],
  ] as const;

  for (const [type, source, target] of metrics) {
    const value = BigInt(payslip[source] ?? 0);
    let bestThreshold = -1n;
    let amount = 0;
    for (const rule of rules) {
      if (rule.Type !== type) continue;
      const threshold = BigInt(rule.Threshold);
      if (threshold > bestThreshold && threshold <= value) {
        bestThreshold = threshold;
        amount = rule.Amount ?? 0;
      }
    }

    if (type === SalaryDetailType.BasicSalary) {
      const base = BigInt(amount) * BigInt(payslipLoginDays(payslip));
      if (base < 0n || base > MAX_INT32) {
        throw new Error('salary basic amount overflows');
      }
      payslip[target] = Number(base);
    } else {
      payslip[target] = amount;
    }
  }
}

export function total(payslip: Decoded): number {
  const fields = [
    'BasicSalary',
    'ActivityBonus',
    'GvgHighestPointBonus',
    'CardLevelBonus',
    'FanAmountBonus',
    'FanEventScoreBonus',
    'ContestScoreBonus',
    'HierarchyGradeBonus',
  ] as const;
  let sum = 0n;
  for (const field of fields) {
    const value = BigInt(payslip[field] ?? 0);
    if (value < 0n) throw new Error('salary amount is negative');
    sum += value;
  }
  if (sum > MAX_INT32) throw new Error('salary amount overflows');
  return Number(sum);
}

export async function companyPoints(
  payslip: Decoded,
  exec: Executor = db,
): Promise<{ amount: number; setting: CompanySalarySetting }> {
  const setting = await getCompanySalarySetting(exec);
  if (!setting) throw new Error('CompanySalarySetting master is missing');
  const activation = BigInt(setting.CalcActivateYear * 100 + setting.CalcActivateMonth);
  if (BigInt(payslipYearMonth(payslip)) < activation) {
    return { amount: 0, setting };
  }
  const amount = BigInt(total(payslip)) * BigInt(setting.PointCoefficientPermil) / 1000n;
  if (amount < 0n || amount > MAX_INT32) {
    throw new Error('salary Company amount overflows');
  }
  return { amount: Number(amount), setting };
}

export async function recordAttendance(
  playerId: string,
  now: Date | number,
  exec: Executor = db,
): Promise<void> {
  const millis = asMillis(now);
  await closeMeasurements(playerId, millis, exec);
  const { year, month } = jstDate(millis);
  if (millis >= measurementEnd(year, month).getTime()) return;
  const state = await findOrNew(playerId, millis, exec);
  if (state.paidAt !== 0n || state.closedAt !== 0n) return;

  const day = new Date(millis + JST_OFFSET_MILLIS).toISOString().slice(0, 10);
  const times = loginTimes(state.payslip);
  const found = times.some((time) =>
    new Date(time + JST_OFFSET_MILLIS).toISOString().slice(0, 10) === day,
  );
  if (!found) {
    times.push(millis);
    times.sort((a, b) => a - b);
  }
  state.payslip.LoginTimes = times;
  await snapshot(playerId, state, millis, exec);
  await upsertSalary(playerId, state, exec);
}

export async function refreshSnapshot(
  playerId: string,
  now: Date | number,
  exec: Executor = db,
): Promise<void> {
  const millis = asMillis(now);
  await closeMeasurements(playerId, millis, exec);
  const { year, month } = jstDate(millis);
  if (millis >= measurementEnd(year, month).getTime()) return;
  const state = await findOrNew(playerId, millis, exec);
  if (state.paidAt !== 0n || state.closedAt !== 0n) return;
  await snapshot(playerId, state, millis, exec);
  await upsertSalary(playerId, state, exec);
}

export async function closeMeasurements(
  playerId: string,
  now: Date | number,
  exec: Executor = db,
): Promise<void> {
  const millis = asMillis(now);
  for (const state of await listSalariesForPlayer(playerId, exec)) {
    const year = Math.trunc(state.yearMonth / 100);
    const month = state.yearMonth % 100;
    const cutoff = measurementEnd(year, month).getTime();
    if (millis < cutoff || state.paidAt !== 0n || state.closedAt !== 0n) continue;
    await creditActiveWork(playerId, state, cutoff, exec);
    state.payslip.AbsenceDays = Math.max(
      0,
      lastDayOfMonth(year, month) - payslipLoginDays(state.payslip),
    );
    state.payslip.ActivityHours = activityHours(state.activityMillis);
    await calculate(state.payslip, exec);
    state.closedAt = BigInt(cutoff);
    await upsertSalary(playerId, state, exec);
  }
}

export async function pendingPayslip(
  playerId: string,
  now: Date | number,
  exec: Executor = db,
): Promise<Decoded | null> {
  const millis = asMillis(now);
  await closeMeasurements(playerId, millis, exec);
  for (const state of await listSalariesForPlayer(playerId, exec)) {
    const year = Math.trunc(state.yearMonth / 100);
    const month = state.yearMonth % 100;
    if (
      state.paidAt !== 0n ||
      payslipLoginDays(state.payslip) === 0 ||
      millis < payTime(year, month).getTime()
    ) {
      continue;
    }
    const payslip = structuredClone(state.payslip);
    const company = await companyPoints(payslip, exec);
    payslip.ArchiveCompanyPoint = company.amount;
    payslip.ArchiveCompanyPointCoefficientPermil = company.setting.PointCoefficientPermil;
    return payslip;
  }
  return null;
}

export async function thisMonthCompanyPoint(
  playerId: string,
  now: Date | number,
  exec: Executor = db,
): Promise<number> {
  const state = await findSalary(playerId, yearMonthOf(asMillis(now)), exec);
  if (!state) return 0;
  return (await companyPoints(state.payslip, exec)).amount;
}

function activityIncrement(millis: bigint, elapsed: number, count: number): bigint {
  const bigintElapsed = BigInt(elapsed);
  const bigintCount = BigInt(count);
  if (count <= 0 || bigintElapsed > MAX_INT64 / bigintCount) {
    throw new Error('salary activity time overflows');
  }
  const increment = bigintElapsed * bigintCount;
  if (millis > MAX_INT64 - increment) throw new Error('salary activity time overflows');
  return increment;
}

// Foreground steps can shorten a run. A late claim or a delayed finish
// timestamp must never exceed this idol's full background step budget.
export function fanEventWorkEnd(start: number, participant: Decoded, stepMillis: number): number {
  return Math.min(Number(participant.FinishTime), start + Number(participant.MaxStep) * stepMillis);
}

export async function recordActivity(
  playerId: string,
  startMs: number,
  endMs: number,
  characters: number,
  now: number,
  exec: Executor = db,
): Promise<void> {
  if (!Number.isSafeInteger(characters) || characters <= 0) throw new Error('salary activity time overflows');
  if (startMs <= 0 || endMs <= startMs) return;
  await closeMeasurements(playerId, now, exec);
  let cursor = startMs;
  while (cursor < endMs) {
    const { year, month } = jstDate(cursor);
    const nextMonth = monthStart(month === 12 ? year + 1 : year, month === 12 ? 1 : month + 1);
    const cutoff = measurementEnd(year, month).getTime();
    const elapsed = Math.max(0, Math.min(endMs, cutoff) - cursor);
    if (elapsed > 0 && now < cutoff) {
      const state = await findOrNew(playerId, cursor, exec);
      if (state.paidAt === 0n && state.closedAt === 0n) {
        state.activityMillis += activityIncrement(state.activityMillis, elapsed, characters);
        state.payslip.ActivityHours = activityHours(state.activityMillis);
        await calculate(state.payslip, exec);
        await upsertSalary(playerId, state, exec);
      }
    }
    cursor = nextMonth;
  }
  await refreshSnapshot(playerId, now, exec);
}

async function creditActiveWork(
  playerId: string,
  state: SalaryState,
  cutoff: number,
  exec: Executor,
): Promise<void> {
  const year = Math.trunc(state.yearMonth / 100);
  const month = state.yearMonth % 100;
  const startOfMonth = monthStart(year, month);
  const add = (startMs: number, endMs: number, count: number): void => {
    const elapsed = Math.max(0, Math.min(cutoff, endMs) - Math.max(startOfMonth, startMs));
    if (elapsed <= 0 || count <= 0) return;
    const increment = activityIncrement(state.activityMillis, elapsed, count);
    state.activityMillis += increment;
  };

  const promotion = await getSingleton(playerId, 'ActivityPromotion', exec) as {
    Run?: { Characters?: unknown[]; StartTime?: number; FinishTime?: number };
  } | null;
  if (promotion?.Run) {
    add(
      Number(promotion.Run.StartTime ?? 0),
      Number(promotion.Run.FinishTime ?? 0),
      promotion.Run.Characters?.length ?? 0,
    );
  }

  const refresh = await getSingleton(playerId, REFRESH_RUN, exec);
  if (refresh) add(Number(refresh.StartTime), Number(refresh.FinishTime), refresh.Characters.length);
  const fan = await getSingleton(playerId, FAN_EVENT_RUN, exec);
  if (fan?.Progress) {
    const start = Number(fan.Progress.StartTime);
    for (const participant of fan.Progress.Characters) {
      add(start, fanEventWorkEnd(start, participant, fan.BackgroundMillis), 1);
    }
  }
}
