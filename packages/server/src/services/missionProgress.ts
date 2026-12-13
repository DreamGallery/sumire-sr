import { score64, scoreValue, type LiveInteger } from '../live/score64.ts';
import { db } from '../db/client.ts';
import type { Executor } from '../db/tx.ts';
import { listMissions } from '../master/index.ts';
import { listElements, putElements } from './playerState.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';

/**
 * Port of Solis `viber/mission_progress.go`: gameplay advances only missions
 * that are already active for the player; nothing here creates mission rows.
 */

const USER_MISSION_MSG = 'Solis.Common.Proto.Transaction.UserMission';

export const MISSION_STATUS_PROGRESS = 1;
export const MISSION_STATUS_CLEAR = 2;
export const MISSION_STATUS_NOT_RECEIVED = 3;

export const REGULAR_CATEGORIES = [3, 1, 2];

export function regularMission(master: Decoded) {
  return REGULAR_CATEGORIES.includes(master.CategoryType) && !master.EventMissionId && !master.CompanyEnjoyCharacterId &&
    !master.CompanyTrustMissionCategoryType && !master.CompanyEnjoyCharacterMissionCategoryType;
}

export function freshMission(master: Decoded, now: number): Decoded | undefined {
  const tiers = Array.isArray(master.Progresses) ? master.Progresses as Decoded[] : [];
  const positive = tiers.map(t => score64(t.Threshold)).filter(t => t > 0n);
  if (!positive.length) return;
  return {
    __msg: USER_MISSION_MSG, MissionId: master.Id, CurrentThreshold: scoreValue(positive.reduce((a, b) => a < b ? a : b)),
    Progress: 0, StatusType: MISSION_STATUS_PROGRESS, LastUpdateTime: now,
  };
}

/** Daily at midnight JST and weekly on Monday at midnight JST. */
export function missionPeriod(category: number, millis: number): number {
  const day = Math.floor((millis + 9 * 3600000) / 86400000);
  if (category === 1) return day;
  if (category === 2) return Math.floor((day + 3) / 7);
  return 0;
}

export function missionExpired(category: number, row: Decoded, now: number): boolean {
  const previous = Number(row.LastUpdateTime ?? 0);
  return previous > 0 && missionPeriod(category, previous) !== missionPeriod(category, now);
}

export const MissionType = {
  LoginTotalCount: 2,
  MissionClearCount: 3,
  QuestMainClearCount: 5,
  QuestContestClearCount: 6,
  QuestDailyClearCount: 7,
  QuestTowerClearCount: 9,
  QuestAllClearCount: 11,
  CardLevelUpCount: 12,
  ContestTotalScoreAchievement: 26,
  PhotoShootTotalCount: 34,
  PointGoldTotalAmount: 36,
  ManagerLevelAchievement: 48,
  QuestSubTowerClearCount: 52,
  CharacterQuestAllClearCount: 66,
  CharacterStartActivityFanEventCount: 69,
  CharacterStartActivityRefreshmentCount: 71,
  QuestAllScoreAchievement: 75,
  CharacterQuestContestScoreAchievement: 80,
  AreaAllMainQuestClearCountAchievement: 82,
  AreaAllTowerQuestClearCountAchievement: 83,
  AreaSubTowerQuestClearCountAchievement: 84,
  ReliabilityAchievement: 49,
  MarathonQuestClearCount: 1201,
  MarathonQuestClearDifficulty: 1202,
  MarathonRaidClearCount: 1203,
  MarathonRaidHostCount: 1204,
  MarathonRaidJoinCount: 1205,
} as const;

/** Solis `AdvanceUserMissions`: adds `amount` to matching active missions. */
export function advanceUserMissions(
  playerId: string,
  missionType: number,
  amount: LiveInteger,
  targetIds: string[],
  exec: Executor = db,
): Promise<Decoded[]> {
  return updateUserMissions(playerId, missionType, amount, false, targetIds, exec);
}

/** Solis `ReachUserMissions`: records an achievement value; never lowers progress. */
export function reachUserMissions(
  playerId: string,
  missionType: number,
  value: LiveInteger,
  targetIds: string[],
  exec: Executor = db,
): Promise<Decoded[]> {
  return updateUserMissions(playerId, missionType, value, true, targetIds, exec);
}

async function updateUserMissions(
  playerId: string,
  missionType: number,
  amount: LiveInteger,
  reach: boolean,
  targetIds: string[],
  exec: Executor,
): Promise<Decoded[]> {
  const stored = await listElements(playerId, 'Missions', exec);
  if (!stored.length) return [];
  if (score64(amount) <= 0n) throw new Error('mission progress amount must be positive');
  const masters = new Map((await listMissions()).map((row) => [String(row.Id), row as unknown as Decoded]));
  const now = Date.now();
  // A play may arrive before the first Mission:List of the new period.
  const active: Decoded[] = [];
  for (const row of stored) {
    const master = masters.get(String(row.MissionId));
    const current = master && regularMission(master) && missionExpired(master.CategoryType, row, now)
      ? freshMission(master, now) : row;
    if (current && missionCanProgress(current)) active.push(current);
  }
  const userById = new Map(active.map((row) => [String(row.MissionId), row]));
  const changed = new Map<string, Decoded>();
  let completed: string[] = [];
  for (const mission of active) {
    const master = masters.get(String(mission.MissionId));
    const step = applyMissionProgress(mission, master, missionType, amount, reach, targetIds, now);
    if (!step.changed) continue;
    changed.set(String(mission.MissionId), mission);
    if (step.newlyCompleted) completed.push(String(mission.MissionId));
  }

  // A newly cleared mission counts once toward each active MissionClearCount
  // mission naming it; that may clear further parents.
  while (completed.length > 0) {
    const increments = new Map<string, number>();
    const hasParent = new Set<string>();
    for (const parent of active) {
      const parentMaster = masters.get(String(parent.MissionId));
      if (!parentMaster || Number(parentMaster.MissionType) !== MissionType.MissionClearCount) continue;
      if (!missionCanProgress(parent)) continue;
      const targets = stringList(parentMaster.TargetIds);
      for (const childId of completed) {
        if (!targets.includes(childId)) continue;
        increments.set(String(parent.MissionId), (increments.get(String(parent.MissionId)) ?? 0) + 1);
        hasParent.add(childId);
      }
    }
    for (const childId of completed) {
      const child = userById.get(childId)!;
      child.StatusType = hasParent.has(childId) ? MISSION_STATUS_CLEAR : MISSION_STATUS_NOT_RECEIVED;
    }
    const next: string[] = [];
    for (const [parentId, increment] of increments) {
      const parent = userById.get(parentId)!;
      const step = addMissionProgress(parent, masters.get(parentId)!, increment, now);
      if (!step.changed) continue;
      changed.set(parentId, parent);
      if (step.newlyCompleted) next.push(parentId);
    }
    completed = next;
  }

  const rows = [...changed.values()];
  for (const row of rows) if (!row.__msg) row.__msg = USER_MISSION_MSG;
  if (rows.length > 0) await putElements(playerId, 'Missions', rows, exec);
  return rows;
}

/**
 * Apply one mission type/amount to a single stored UserMission row. Pure: it
 * mutates only `mission`. Shared by `updateUserMissions` and the unit tests.
 */
export function applyMissionProgress(
  mission: Decoded,
  master: Decoded | undefined,
  missionType: number,
  amount: LiveInteger,
  reach: boolean,
  targetIds: string[],
  now: number,
): { newlyCompleted: boolean; changed: boolean } {
  if (!master || Number(master.MissionType) !== missionType) return { newlyCompleted: false, changed: false };
  if (!missionTargetsMatch(stringList(master.TargetIds), targetIds)) {
    return { newlyCompleted: false, changed: false };
  }
  return reach
    ? reachMissionProgress(mission, master, amount, now)
    : addMissionProgress(mission, master, amount, now);
}

function reachMissionProgress(mission: Decoded, master: Decoded, value: LiveInteger, now: number) {
  if (score64(value) <= score64(mission.Progress)) return { newlyCompleted: false, changed: false };
  return addMissionProgress(mission, master, scoreValue(score64(value) - score64(mission.Progress)), now);
}

function addMissionProgress(mission: Decoded, master: Decoded, amount: LiveInteger, now: number) {
  if (!missionCanProgress(mission)) return { newlyCompleted: false, changed: false };
  const progress = score64(mission.Progress);
  const current = score64(mission.CurrentThreshold);
  if (current === 0n) throw new Error(`mission ${String(mission.MissionId)} has invalid user progress`);
  const thresholds = (Array.isArray(master.Progresses) ? master.Progresses as Decoded[] : []).map(p => score64(p.Threshold));
  if (!thresholds.includes(current)) {
    throw new Error(`mission ${String(mission.MissionId)} user threshold is absent from master data`);
  }
  const maximum = thresholds.reduce((a, b) => a > b ? a : b, 0n);
  const total = progress + score64(amount);
  const reached = total >= current;
  const oldStatus = Number(mission.StatusType ?? 0);
  mission.Progress = scoreValue(total < maximum ? total : maximum);
  mission.LastUpdateTime = now;
  if (oldStatus === MISSION_STATUS_CLEAR && reached) mission.StatusType = MISSION_STATUS_NOT_RECEIVED;
  return { newlyCompleted: oldStatus === MISSION_STATUS_PROGRESS && reached, changed: true };
}

function missionCanProgress(mission: Decoded): boolean {
  const status = Number(mission.StatusType ?? 0);
  return status === MISSION_STATUS_PROGRESS || status === MISSION_STATUS_CLEAR || status === MISSION_STATUS_NOT_RECEIVED;
}

function missionTargetsMatch(masterTargetIds: string[], actionTargetIds: string[]): boolean {
  if (masterTargetIds.length === 0) return true;
  return actionTargetIds.some((id) => masterTargetIds.includes(id));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}
