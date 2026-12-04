// Per-player race rank grade. The race grade comes from the player's VENUS
// grade and is frozen into their race state the first time they open the race.
// Diamond (VENUS Diamond and BIG4) is the only group that is split: the top
// half by VENUS points (the players with fewer than `floor(n / 2)` strictly
// greater totals) stays diamond2 and the rest drops to diamond1, but only when
// both sides of that cut hold at least `diamondSplitMinGroupSize` players.
// Without a split every Diamond player is diamond2, the default grade. Every
// other VENUS grade maps straight onto its race grade.
import { db } from '../../db/client.ts';
import type { Executor } from '../../db/tx.ts';
import { listHierarchyDetailGrades } from '../../master/index.ts';
import { isSandbox } from '../../profile.ts';
import {
  hierarchyStandingResolver,
  leaderboardGrades,
  listHierarchyTotals,
  loadHierarchyStanding,
  type Grade,
} from '../hierarchy.ts';
import type { RaceState } from './state.ts';
import {
  RACE_DEFAULT_DIAMOND_SPLIT_MIN_GROUP_SIZE,
  RACE_RANK_GRADE_BY_HIERARCHY_GRADE,
  RACE_RANK_GRADE_ID_CHALLENGER,
  RACE_RANK_GRADE_ID_DIAMOND1,
  RACE_RANK_GRADE_ID_DIAMOND2,
  type RaceConfig,
} from './types.ts';

/** VENUS Diamond group: hie-001 is BIG4, hie-002 is Diamond. */
const DIAMOND_HIERARCHY_GRADE_IDS = ['hie-001', 'hie-002'];

export type RaceDiamondGrade =
  | typeof RACE_RANK_GRADE_ID_DIAMOND1
  | typeof RACE_RANK_GRADE_ID_DIAMOND2;

/**
 * Race rank grade a VENUS grade starts at. A missing or unknown grade (no VENUS
 * standing yet, or a master grade the mapping does not know) is challenger.
 */
export function initialRaceRankGrade(gradeId: string | null | undefined): string {
  if (!gradeId) return RACE_RANK_GRADE_ID_CHALLENGER;
  return RACE_RANK_GRADE_BY_HIERARCHY_GRADE[gradeId] ?? RACE_RANK_GRADE_ID_CHALLENGER;
}

/**
 * Split one player inside the Diamond group.
 *
 * `diamondTotalsDesc` holds the VENUS totals of every Diamond-group player,
 * sorted descending. The top half goes up: a player stays in diamond2 when the
 * number of strictly greater totals is below `floor(n / 2)`, so players tied
 * exactly on the boundary move as a group. The split (the lower half dropping
 * to diamond1) only applies when BOTH sides of that cut hold at least
 * `minGroupSize` players; otherwise everyone stays diamond2.
 */
export function diamondSplitGrade(
  diamondTotalsDesc: number[],
  playerTotal: number,
  minGroupSize: number,
): RaceDiamondGrade {
  const totalCount = diamondTotalsDesc.length;
  const half = Math.floor(totalCount / 2);
  // Up is every player whose strictly-greater count stays below the cut (the
  // whole tied group at the boundary moves up together).
  let up = 0;
  for (let start = 0; start < totalCount; ) {
    let end = start + 1;
    while (end < totalCount && diamondTotalsDesc[end] === diamondTotalsDesc[start]) end += 1;
    if (start < half) up += end - start;
    start = end;
  }
  if (up < minGroupSize || totalCount - up < minGroupSize) return RACE_RANK_GRADE_ID_DIAMOND2;
  let ahead = 0;
  for (const total of diamondTotalsDesc) {
    if (total > playerTotal) ahead += 1;
  }
  return ahead < half ? RACE_RANK_GRADE_ID_DIAMOND2 : RACE_RANK_GRADE_ID_DIAMOND1;
}

/** One player's VENUS total, as stored in the hierarchy leaderboard. */
export type HierarchyTotal = { playerId: string; total: number };

/**
 * Players of the Diamond group among `totals`, in descending total order.
 *
 * Pure and exported so the grouping can be tested without a database. It walks
 * one descending order and derives each total's competition rank as 1 + the
 * number of totals strictly greater that are also at/above the leaderboard
 * floor — the same rule as `leaderboardRankFor` — instead of re-ranking and
 * re-sorting the grades per row.
 */
export function diamondGroupTotals(
  grades: Grade[],
  totals: ReadonlyArray<HierarchyTotal>,
): HierarchyTotal[] {
  const { minPoint } = leaderboardGrades(grades);
  const resolve = hierarchyStandingResolver(grades);
  const sorted = [...totals].sort((a, b) => b.total - a.total);
  const group: HierarchyTotal[] = [];
  // Sorted entries already walked whose total counts towards the rank floor.
  let ahead = 0;
  for (let start = 0; start < sorted.length; ) {
    const total = sorted[start].total;
    let end = start + 1;
    while (end < sorted.length && sorted[end].total === total) end += 1;
    const standing = resolve(total, 1 + ahead);
    if (DIAMOND_HIERARCHY_GRADE_IDS.includes(standing.gradeId)) {
      for (let index = start; index < end; index += 1) group.push(sorted[index]);
    }
    if (total >= minPoint) ahead += end - start;
    start = end;
  }
  return group;
}

/**
 * VENUS totals of the whole Diamond group, descending, including `playerTotal`
 * even when the player has no stored hierarchy row yet.
 */
async function loadDiamondGroupTotals(
  playerId: string,
  playerTotal: number,
  exec: Executor,
): Promise<number[]> {
  // Sandbox standings are synthetic and only the player's own exists; reading
  // every other player's real total there would leak official-server data.
  if (isSandbox()) return [playerTotal];
  const totals = await listHierarchyTotals(exec);
  const grades = (await listHierarchyDetailGrades()) as Grade[];
  const group = new Map(
    diamondGroupTotals(grades, totals).map((entry) => [entry.playerId, entry.total]),
  );
  group.set(playerId, playerTotal);
  return [...group.values()].sort((a, b) => b - a);
}

/**
 * Freeze the player's race rank grade into `state` when it is not set yet.
 * Returns true when the state changed (and must be saved), false once a grade
 * is already stored — a stored grade is never re-derived.
 */
export async function ensureRaceRankGrade(
  playerId: string,
  state: RaceState,
  config: RaceConfig,
  exec: Executor = db,
): Promise<boolean> {
  if (state.rankGradeId !== null) return false;
  const standing = await loadHierarchyStanding(playerId, exec);
  const mapped = initialRaceRankGrade(standing.gradeId);
  if (mapped === RACE_RANK_GRADE_ID_DIAMOND2) {
    const totals = await loadDiamondGroupTotals(playerId, standing.total, exec);
    state.rankGradeId = diamondSplitGrade(
      totals,
      standing.total,
      config.diamondSplitMinGroupSize ?? RACE_DEFAULT_DIAMOND_SPLIT_MIN_GROUP_SIZE,
    );
  } else {
    state.rankGradeId = mapped;
  }
  return true;
}
