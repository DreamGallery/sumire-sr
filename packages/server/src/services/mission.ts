import { eq } from 'drizzle-orm';
import { register } from './handlers.ts';
import { db } from '../db/client.ts';
import { withPlayerTx } from '../db/tx.ts';
import { players } from '../db/schema.ts';
import { alreadyClaimed, claimOnce } from '../db/claims.ts';
import { getMission, listMissions } from '../master/index.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { ConditionEvaluator } from './conditions.ts';
import {
  freshMission, missionExpired, missionPeriod, regularMission, REGULAR_CATEGORIES,
  MISSION_STATUS_CLEAR, MISSION_STATUS_NOT_RECEIVED, MISSION_STATUS_PROGRESS, MissionType,
} from './missionProgress.ts';
import { score64, scoreValue } from '../live/score64.ts';
import { applyRewardRefs } from '../master/reward.ts';
import { getSingleton, listElements, putElements } from './playerState.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';

const MISSION_RESPONSE_MSG = 'Solis.Common.Proto.Api.MissionReceiveResponse';
const COMMON_RESPONSE_MSG = 'Solis.Common.Proto.Api.CommonResponse';
const UPDATED_DATA_MSG = 'Solis.Common.Proto.Api.UpdatedData';
const DELETED_DATA_MSG = 'Solis.Common.Proto.Api.DeletedData';
const USER_MISSION_MSG = 'Solis.Common.Proto.Transaction.UserMission';
const URL_TRANSITION_RESPONSE_MSG = 'Solis.Common.Proto.Api.MissionURLTransitionResponse';

const STATUS_RECEIVED = 4;

register('Mission:List', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  const catalog = (await listMissions()).filter(regularMission).sort((a, b) =>
    REGULAR_CATEGORIES.indexOf(Number(a.CategoryType)) - REGULAR_CATEGORIES.indexOf(Number(b.CategoryType)) ||
    (a.Id < b.Id ? -1 : a.Id > b.Id ? 1 : 0));
  return withPlayerTx(player.id, async tx => {
    const now = Date.now();
    const conditions = new ConditionEvaluator(player.id, now, tx);
    await conditions.prime(catalog.map(m => m.ViewConditionId ?? ''));
    const rows = await listElements(player.id, 'Missions', tx);
    const byId = new Map(rows.map(row => [row.MissionId, row]));
    const totals = await getSingleton(player.id, 'TotalCount', tx);
    const clears = new Set((await listElements(player.id, 'Quests', tx)).filter(q => q.LastClearedTime).map(q => q.QuestId));
    const characters = await listElements(player.id, 'Characters', tx);
    // Reconstruct only lower bounds backed by this player's persisted state.
    const progressFloor = (master: Decoded) => {
      if (master.CategoryType !== 3) return 0;
      const targets: string[] = master.TargetIds ?? [];
      switch (master.MissionType) {
        case MissionType.LoginTotalCount: return totals?.LoginCount;
        case MissionType.PhotoShootTotalCount: return totals?.PhotoShootCount;
        case MissionType.PointGoldTotalAmount: return totals?.PointGoldAmount;
        case MissionType.ManagerLevelAchievement: return player.level;
        case MissionType.QuestMainClearCount: return targets.filter(id => clears.has(id)).length;
        case MissionType.QuestAllClearCount: return targets.length ? 0 : clears.size;
        case MissionType.ReliabilityAchievement:
          return Math.max(0, ...characters.filter(c => targets.includes(c.CharacterId)).map(c => Number(c.Reliability ?? 0)));
        default: return 0;
      }
    };
    const visible: Decoded[] = [];
    const changed: Decoded[] = [];
    for (const master of catalog) {
      if (!(await conditions.satisfied(master.ViewConditionId))) continue;
      const tiers = master.Progresses as Decoded[] | null;
      if (!tiers?.length) continue;
      let row = byId.get(master.Id);
      const reset = !row || missionExpired(Number(master.CategoryType), row, now);
      if (reset) row = freshMission(master, now);
      if (!row) continue;
      const previous = score64(row.Progress);
      const floor = score64(progressFloor(master));
      if (row.StatusType !== STATUS_RECEIVED && floor > previous) {
        const cap = tiers.reduce((n, t) => score64(t.Threshold) > n ? score64(t.Threshold) : n, 0n);
        const value = floor < cap ? floor : cap;
        if (value > previous) {
          row.Progress = scoreValue(value);
          row.LastUpdateTime = now;
          if (value >= score64(row.CurrentThreshold)) {
            row.StatusType = value === score64(row.CurrentThreshold) ? MISSION_STATUS_CLEAR : MISSION_STATUS_NOT_RECEIVED;
          }
        }
      }
      if (reset || previous !== score64(row.Progress)) changed.push(row);
      visible.push(row);
    }
    if (changed.length) await putElements(player.id, 'Missions', changed, tx);
    return {
      __msg: ctx.responseShape, UserMissions: visible,
      CommonResponse: commonResponse({ __msg: UPDATED_DATA_MSG, Missions: changed }),
    };
  });
}, { ownsState: true });

/**
 * `Mission:Receive` — server-authoritative. For each requested mission it finds
 * the next unclaimed threshold in the master `Mission.Progresses`, verifies the
 * player has reached it, claims it exactly once, applies the reward, and returns
 * the updated `Missions` plus the granted `Items`/`Points`/`Balance`.
 */
register(
  'Mission:Receive',
  async (ctx) => {
    const req = ctx.request;
    if (!req) throw new Error('Mission:Receive: missing request');
    const accountId = ctx.auth.ok ? ctx.auth.claims?.sub : undefined;
    if (!accountId) throw new Error('Mission:Receive: unauthenticated');
    const [pl] = await db.select().from(players).where(eq(players.accountId, accountId)).limit(1);
    if (!pl) throw new Error('Mission:Receive: no player for account');

    const ids = Array.isArray(req.MissionIds) ? (req.MissionIds as string[]) : [];
    const results: Decoded[] = [];

    const updated = await withPlayerTx(pl.id, async (tx) => {
      const acc: Decoded = { __msg: UPDATED_DATA_MSG } as Decoded;
      const items: Decoded[] = [];
      const points: Decoded[] = [];
      const missions: Decoded[] = [];
      let balance: Decoded | null = null;

      const current = await listElements(pl.id, 'Missions', tx);
      const byId = new Map(current.map((m) => [String(m.MissionId), m]));

      const now = Date.now();
      const conditions = new ConditionEvaluator(pl.id, now, tx);
      for (const missionId of new Set(ids)) {
        const mission = await getMission(missionId);
        const progresses = (mission?.Progresses as Decoded[] | null) ?? [];
        if (!progresses.length) continue;

        const um = byId.get(missionId);
        const general = mission && regularMission(mission);
        const category = Number(mission?.CategoryType);
        if (general && (!um || ![MISSION_STATUS_CLEAR, MISSION_STATUS_NOT_RECEIVED].includes(um.StatusType) ||
            missionExpired(category, um, now) || !(await conditions.satisfied(mission.ViewConditionId)))) continue;
        const period = general ? missionPeriod(category, now) : 0;
        const claimKey = (threshold: unknown) => [missionId, String(threshold), ...(period ? [period] : [])].join(':');
        let chosen: Decoded | null = null;
        for (const p of progresses) {
          const threshold = score64(p.Threshold);
          if (general && threshold !== score64(um?.CurrentThreshold)) continue;
          if (!(await alreadyClaimed(pl.id, 'mission', claimKey(threshold), tx))) {
            chosen = p;
            break;
          }
        }
        if (!chosen) continue;
        const threshold = score64(chosen.Threshold);
        const progress = score64(um?.Progress ?? (general ? 0 : threshold));
        if (progress < threshold) continue;

        const won = await claimOnce(pl.id, 'mission', claimKey(threshold), tx);
        if (!won) continue;

        const rewardSet = chosen.RewardSetId == null ? null : String(chosen.RewardSetId);
        if (rewardSet) {
          const applied = await applyRewardRefs(pl.id, [rewardSet], tx);
          results.push(...applied.results);
          if (applied.updated) {
            items.push(...((applied.updated.Items as Decoded[]) ?? []));
            points.push(...((applied.updated.Points as Decoded[]) ?? []));
            if (applied.updated.Balance) balance = applied.updated.Balance as Decoded;
          }
        }

        const next = progresses.find((p) => score64(p.Threshold) > threshold);
        let status = STATUS_RECEIVED;
        if (general && next) status = progress >= score64(next.Threshold) ? MISSION_STATUS_CLEAR : MISSION_STATUS_PROGRESS;
        const updatedMission: Decoded = {
          __msg: USER_MISSION_MSG,
          MissionId: missionId,
          CurrentThreshold: scoreValue(next?.Threshold ?? threshold),
          Progress: scoreValue(progress),
          StatusType: status,
          LastUpdateTime: general ? um?.LastUpdateTime ?? now : now,
        } as Decoded;
        missions.push(updatedMission);
      }

      if (items.length) acc.Items = items;
      if (points.length) acc.Points = points;
      if (balance) acc.Balance = balance;
      if (missions.length) acc.Missions = missions;
      if (missions.length) await putElements(pl.id, 'Missions', missions, tx);
      return acc;
    });

    ctx.fastifyReq.log.info(
      { accountId, serverUserId: pl.id, requested: ids.length, granted: results.length },
      'mission receive (server-authoritative)',
    );

    return {
      __msg: MISSION_RESPONSE_MSG,
      Results: results,
      CommonResponse: {
        __msg: COMMON_RESPONSE_MSG,
        UpdatedData: updated,
        DeletedData: { __msg: DELETED_DATA_MSG } as Decoded,
      },
    } as Decoded;
  },
  { ownsState: true },
);

/**
 * `Mission:URLTransition` — no-op stub.
 *
 * Solis returns `MissionURLTransitionResponse` with an empty `CommonResponse`
 * (containing an empty `UpdatedData` and an empty `DeletedData`).  Sumire-sr
 * mirrors this exactly: no state change, no URL validation, no mission
 * progress tracking.
 *
 * Solis source: solis-server/internal/server/rpc/servers/mission/url_transition.go:10-14
 */
register(
  'Mission:URLTransition',
  async (ctx) => {
    const req = ctx.request;
    if (!req) throw new Error('Mission:URLTransition: missing request');

    return {
      __msg: URL_TRANSITION_RESPONSE_MSG,
      CommonResponse: {
        __msg: COMMON_RESPONSE_MSG,
        UpdatedData: { __msg: UPDATED_DATA_MSG } as Decoded,
        DeletedData: { __msg: DELETED_DATA_MSG } as Decoded,
      },
    } as Decoded;
  },
  { ownsState: true },
);
