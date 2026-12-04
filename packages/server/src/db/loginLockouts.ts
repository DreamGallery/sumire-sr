/**
 * Persistent, fixed-window link-password login lockouts. Rows are keyed by the
 * normalized submitted public user id, including ids with no matching account.
 */
import { eq, sql } from 'drizzle-orm';
import { db } from './client.ts';
import { loginLockouts } from './schema.ts';
import type { Executor } from './tx.ts';

export const LOCKOUT_MAX_FAILURES = 5;
export const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

export type LoginLockoutRow = typeof loginLockouts.$inferSelect;

export async function getLockout(
  userId: string,
  executor: Executor = db,
): Promise<LoginLockoutRow | undefined> {
  const [row] = await executor
    .select()
    .from(loginLockouts)
    .where(eq(loginLockouts.userId, userId))
    .limit(1);
  return row;
}

export function isLocked(row: LoginLockoutRow | undefined, now: Date): boolean {
  return row?.lockedUntil != null && row.lockedUntil > now;
}

/**
 * Record one failure in a single atomic upsert. The CASE expressions inspect
 * the conflicting row so concurrent attempts cannot lose failure counts.
 */
export async function recordLoginFailure(
  userId: string,
  now: Date,
  executor: Executor = db,
): Promise<LoginLockoutRow> {
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  const startFresh = sql<boolean>`(
    ${loginLockouts.lockedUntil} <= ${nowSql}
    or ${loginLockouts.windowStartedAt} is null
    or ${nowSql} - ${loginLockouts.windowStartedAt} >= ${LOCKOUT_WINDOW_MS} * interval '1 millisecond'
  )`;
  const nextFailureCount = sql<number>`(
    case when ${startFresh} then 1 else ${loginLockouts.failureCount} + 1 end
  )`;
  const [row] = await executor
    .insert(loginLockouts)
    .values({
      userId,
      failureCount: 1,
      windowStartedAt: now,
      lockedUntil: LOCKOUT_MAX_FAILURES <= 1
        ? new Date(now.getTime() + LOCKOUT_DURATION_MS)
        : null,
      lastFailureAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: loginLockouts.userId,
      set: {
        failureCount: nextFailureCount,
        windowStartedAt: sql`case when ${startFresh} then ${nowSql} else ${loginLockouts.windowStartedAt} end`,
        lockedUntil: sql`case when ${nextFailureCount} >= ${LOCKOUT_MAX_FAILURES} then ${new Date(now.getTime() + LOCKOUT_DURATION_MS).toISOString()}::timestamptz else null end`,
        lastFailureAt: now,
        updatedAt: now,
      },
    })
    .returning();
  return row;
}

export async function clearLockout(
  userId: string,
  executor: Executor = db,
): Promise<boolean> {
  const rows = await executor
    .delete(loginLockouts)
    .where(eq(loginLockouts.userId, userId))
    .returning({ userId: loginLockouts.userId });
  return rows.length > 0;
}
