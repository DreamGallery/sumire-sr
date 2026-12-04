/**
 * Admin visibility and recovery for link-password login lockouts.
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { db } from '../db/client.ts';
import { getCredentials } from '../db/credentials.ts';
import { clearLockout, getLockout, isLocked } from '../db/loginLockouts.ts';
import { accounts } from '../db/schema.ts';
import { clearIpFailuresForUser } from '../services/migration.ts';
import { requireAdmin, type AdminRouteDeps } from './admin.ts';

export interface AdminAccountRouteDeps {
  admin: AdminRouteDeps;
}

const PUBLIC_USER_ID = /^[A-Z0-9]{1,32}$/;

function normalizePublicUserId(value: string): string | null {
  const publicUserId = value.trim().toUpperCase();
  return PUBLIC_USER_ID.test(publicUserId) ? publicUserId : null;
}

export const adminAccountRoutes: FastifyPluginAsync<AdminAccountRouteDeps> = async (app, opts) => {
  const viewer = requireAdmin('viewer', opts.admin);
  const owner = requireAdmin('owner', opts.admin);
  const now = opts.admin.now ?? (() => new Date());

  app.get('/sumire/admin/accounts/:publicUserId/login-status', { preHandler: viewer }, async (req, reply) => {
    const { publicUserId: submitted } = req.params as { publicUserId: string };
    const publicUserId = normalizePublicUserId(submitted);
    if (!publicUserId) return reply.code(400).send({ error: 'invalid user id' });

    const [[acct], lock] = await Promise.all([
      db
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.seedId, publicUserId), isNull(accounts.deletedAt)))
        .limit(1),
      getLockout(publicUserId),
    ]);
    const credential = acct ? await getCredentials(acct.id) : undefined;
    return {
      publicUserId,
      accountExists: Boolean(acct),
      hasPassword: Boolean(credential),
      failureCount: lock?.failureCount ?? 0,
      windowStartedAt: lock?.windowStartedAt?.toISOString() ?? null,
      lockedUntil: lock?.lockedUntil?.toISOString() ?? null,
      locked: isLocked(lock, now()),
      lastFailureAt: lock?.lastFailureAt?.toISOString() ?? null,
    };
  });

  app.post('/sumire/admin/accounts/:publicUserId/unlock', { preHandler: owner }, async (req, reply) => {
    const { publicUserId: submitted } = req.params as { publicUserId: string };
    const publicUserId = normalizePublicUserId(submitted);
    if (!publicUserId) return reply.code(400).send({ error: 'invalid user id' });

    const hadLock = await clearLockout(publicUserId);
    clearIpFailuresForUser(publicUserId);
    req.log.warn({ publicUserId }, 'admin unlocked link-password login');
    return { publicUserId, unlocked: true, hadLock };
  });
};
