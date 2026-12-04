// Race rank grade: VENUS grade mapping, Diamond split and the frozen grade
// lookup. Pure tests; no database is required.
//
//   node --test src/services/race/rankGrade.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { leaderboardRankFor, resolveHierarchyStanding, type Grade } from '../hierarchy.ts';
import { defaultRaceDraft, racePlugin } from './plugin.ts';
import { diamondGroupTotals, diamondSplitGrade, initialRaceRankGrade } from './rankGrade.ts';
import { emptyRaceState } from './state.ts';
import { raceRankGradeFor } from './userRaceInfo.ts';
import {
  RACE_RANK_GRADE_BY_HIERARCHY_GRADE,
  RACE_RANK_GRADE_DEFAULTS,
  RACE_RANK_GRADE_ID_CHALLENGER,
  RACE_RANK_GRADE_ID_DIAMOND1,
  RACE_RANK_GRADE_ID_DIAMOND2,
  type RaceDraft,
} from './types.ts';

const RACE_ID = 'race-26-0226';
const DIAMOND_GRADE_IDS = ['hie-001', 'hie-002'];

/** Master `HierarchyDetailGrade` rows of the corpus (same fixture as hierarchy.test.ts). */
const GRADES: Grade[] = [
  { Id: 'hie-001-001', HierarchyGradeId: 'hie-001', RequiredHierarchyPoint: 25000, RequiredHierarchyRank: 4 },
  { Id: 'hie-002-001', HierarchyGradeId: 'hie-002', RequiredHierarchyPoint: 15000, RequiredHierarchyRank: 1000 },
  { Id: 'hie-003-001', HierarchyGradeId: 'hie-003', RequiredHierarchyPoint: 10000, RequiredHierarchyRank: 2000 },
  { Id: 'hie-004-001', HierarchyGradeId: 'hie-004', RequiredHierarchyPoint: 7000, RequiredHierarchyRank: null },
  { Id: 'hie-004-002', HierarchyGradeId: 'hie-004', RequiredHierarchyPoint: 6200, RequiredHierarchyRank: null },
  { Id: 'hie-004-003', HierarchyGradeId: 'hie-004', RequiredHierarchyPoint: 5400, RequiredHierarchyRank: null },
  { Id: 'hie-005-001', HierarchyGradeId: 'hie-005', RequiredHierarchyPoint: 4500, RequiredHierarchyRank: null },
  { Id: 'hie-005-002', HierarchyGradeId: 'hie-005', RequiredHierarchyPoint: 3700, RequiredHierarchyRank: null },
  { Id: 'hie-005-003', HierarchyGradeId: 'hie-005', RequiredHierarchyPoint: 3000, RequiredHierarchyRank: null },
  { Id: 'hie-006-001', HierarchyGradeId: 'hie-006', RequiredHierarchyPoint: 2000, RequiredHierarchyRank: null },
  { Id: 'hie-006-002', HierarchyGradeId: 'hie-006', RequiredHierarchyPoint: 1500, RequiredHierarchyRank: null },
  { Id: 'hie-006-003', HierarchyGradeId: 'hie-006', RequiredHierarchyPoint: 1000, RequiredHierarchyRank: null },
  { Id: 'hie-007-001', HierarchyGradeId: 'hie-007', RequiredHierarchyPoint: 600, RequiredHierarchyRank: null },
  { Id: 'hie-007-002', HierarchyGradeId: 'hie-007', RequiredHierarchyPoint: 300, RequiredHierarchyRank: null },
  { Id: 'hie-007-003', HierarchyGradeId: 'hie-007', RequiredHierarchyPoint: null, RequiredHierarchyRank: null },
];

/** `count` descending totals, strictly apart so the rank order is clear. */
function descending(count: number, top = 100_000): number[] {
  return Array.from({ length: count }, (_, index) => top - index);
}

function rankGradeErrors(draft: RaceDraft) {
  return racePlugin
    .validate(draft)
    .filter((issue) => issue.severity === 'error' && issue.path.startsWith('rankGrades'));
}

test('diamond stays whole (all diamond2) below 300 players per half', () => {
  const totals = descending(599);
  assert.equal(diamondSplitGrade(totals, totals[0], 300), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade(totals, totals[299], 300), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade(totals, totals[598], 300), RACE_RANK_GRADE_ID_DIAMOND2);
});

test('a lone Diamond player (the sandbox group) is diamond2', () => {
  assert.equal(diamondSplitGrade([5000], 5000, 300), RACE_RANK_GRADE_ID_DIAMOND2);
});

test('600 players split into the top 300 diamond2 and the rest diamond1', () => {
  const totals = descending(600);
  assert.equal(diamondSplitGrade(totals, totals[0], 300), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade(totals, totals[299], 300), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade(totals, totals[300], 300), RACE_RANK_GRADE_ID_DIAMOND1);
  assert.equal(diamondSplitGrade(totals, totals[599], 300), RACE_RANK_GRADE_ID_DIAMOND1);
});

test('players tied on the split boundary go up together', () => {
  // 299 above the tie, five players tied on 1000, then 300 below: up is 304
  // and down 300, so both sides still clear the 300 minimum.
  const totals = [
    ...descending(299, 2000),
    ...Array.from({ length: 5 }, () => 1000),
    ...Array.from({ length: 300 }, () => 999),
  ];
  assert.equal(totals.length, 604);
  assert.equal(diamondSplitGrade(totals, 1000, 300), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade(totals, 999, 300), RACE_RANK_GRADE_ID_DIAMOND1);
});

test('a boundary tie that leaves a side below the minimum does not split (all diamond2)', () => {
  // 350 tied at the top and 250 below: the tie moves up together, leaving only
  // 250 on the lower side, so everyone stays diamond2.
  const totals = [
    ...Array.from({ length: 350 }, () => 2000),
    ...Array.from({ length: 250 }, () => 1000),
  ];
  assert.equal(totals.length, 600);
  assert.equal(diamondSplitGrade(totals, 2000, 300), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade(totals, 1000, 300), RACE_RANK_GRADE_ID_DIAMOND2);
});

test('a minimum above the group size never splits (all diamond2)', () => {
  const totals = descending(299);
  assert.equal(diamondSplitGrade(totals, totals[0], 300), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade(totals, totals[298], 300), RACE_RANK_GRADE_ID_DIAMOND2);
});

test('a minimum of one player splits a group of two', () => {
  assert.equal(diamondSplitGrade([200, 100], 200, 1), RACE_RANK_GRADE_ID_DIAMOND2);
  assert.equal(diamondSplitGrade([200, 100], 100, 1), RACE_RANK_GRADE_ID_DIAMOND1);
});

test('the one-pass Diamond grouping matches per-row standing resolution', () => {
  // Ties and near-misses around Platinum / Diamond / BIG4 point boundaries.
  const values = [
    26_000, 25_000, 25_000, 24_999, 20_000, 15_001, 15_000, 15_000, 14_999,
    12_000, 10_000, 10_000, 9_999, 5_000, 300, 0,
  ];
  const totals = values.map((total, index) => ({ playerId: `p-${index}`, total }));
  const allTotals = values;

  const expected = totals
    .filter((entry) => {
      const rank = leaderboardRankFor(GRADES, allTotals, entry.total);
      const standing = resolveHierarchyStanding(GRADES, entry.total, rank);
      return DIAMOND_GRADE_IDS.includes(standing.gradeId);
    })
    .map((entry) => entry.playerId)
    .sort();

  const grouped = diamondGroupTotals(GRADES, totals);
  assert.deepEqual(grouped.map((entry) => entry.playerId).sort(), expected);
  // The helper also returns the group in descending total order.
  const totalsInOrder = grouped.map((entry) => entry.total);
  assert.deepEqual(totalsInOrder, [...totalsInOrder].sort((a, b) => b - a));
});

test('every VENUS grade maps onto its race rank grade', () => {
  const expected: Record<string, string> = {
    'hie-001': RACE_RANK_GRADE_ID_DIAMOND2,
    'hie-002': RACE_RANK_GRADE_ID_DIAMOND2,
    'hie-003': 'race_rank_grade-platinum',
    'hie-004': 'race_rank_grade-gold',
    'hie-005': 'race_rank_grade-silver',
    'hie-006': 'race_rank_grade-bronze',
    'hie-007': RACE_RANK_GRADE_ID_CHALLENGER,
  };
  assert.deepEqual(RACE_RANK_GRADE_BY_HIERARCHY_GRADE, expected);
  for (const [hierarchyGradeId, raceGradeId] of Object.entries(expected)) {
    assert.equal(initialRaceRankGrade(hierarchyGradeId), raceGradeId, hierarchyGradeId);
  }
  assert.equal(initialRaceRankGrade('hie-999'), RACE_RANK_GRADE_ID_CHALLENGER);
  assert.equal(initialRaceRankGrade(''), RACE_RANK_GRADE_ID_CHALLENGER);
  assert.equal(initialRaceRankGrade(null), RACE_RANK_GRADE_ID_CHALLENGER);
});

test('RankGradeNumber is the frozen grade position and an unset grade reads as 1', () => {
  const config = defaultRaceDraft(RACE_ID);
  const platinum = raceRankGradeFor(config, {
    ...emptyRaceState(),
    rankGradeId: 'race_rank_grade-platinum',
  });
  assert.equal(platinum.grade.id, 'race_rank_grade-platinum');
  assert.equal(platinum.number, 5);

  const unset = raceRankGradeFor(config, emptyRaceState());
  assert.equal(unset.grade.id, RACE_RANK_GRADE_ID_CHALLENGER);
  assert.equal(unset.number, 1);

  // A grade id that is no longer in the authored ladder also reads as grade 1.
  const removed = raceRankGradeFor(config, {
    ...emptyRaceState(),
    rankGradeId: 'race_rank_grade-retired',
  });
  assert.equal(removed.grade.id, RACE_RANK_GRADE_ID_CHALLENGER);
  assert.equal(removed.number, 1);
});

test('parseDraft restores the canonical ladder for an old-order draft', () => {
  const draft = defaultRaceDraft(RACE_ID);
  // The pre-VENUS ladder stored bronze first and challenger last, with the
  // panel-count thresholds attached to each grade.
  const oldOrder = [
    ['race_rank_grade-bronze', 0],
    ['race_rank_grade-silver', 50],
    ['race_rank_grade-gold', 120],
    ['race_rank_grade-platinum', 200],
    ['race_rank_grade-diamond1', 300],
    ['race_rank_grade-diamond2', 450],
    ['race_rank_grade-challenger', 600],
  ].map(([id, hierarchyPointFrom]) => ({
    id: id as string,
    name: String(id),
    hierarchyPointFrom: hierarchyPointFrom as number,
    topColorCode: '',
    bottomColorCode: '',
  }));

  const parsed = racePlugin.parseDraft({ ...draft, rankGrades: oldOrder });
  assert.deepEqual(
    parsed.rankGrades.map((grade) => grade.id),
    RACE_RANK_GRADE_DEFAULTS.map((grade) => grade.id),
  );
  // The reordered ladder also gets the default display thresholds back, so the
  // challenger starts at 0 and the draft validates.
  assert.equal(parsed.rankGrades[0].id, RACE_RANK_GRADE_ID_CHALLENGER);
  assert.equal(parsed.rankGrades[0].hierarchyPointFrom, 0);
  assert.deepEqual(
    parsed.rankGrades.map((grade) => grade.hierarchyPointFrom),
    RACE_RANK_GRADE_DEFAULTS.map((grade) => grade.hierarchyPointFrom),
  );
  assert.deepEqual(rankGradeErrors(parsed), []);

  // Any other id list stays exactly as authored.
  const custom = oldOrder.slice(0, 3);
  assert.deepEqual(
    racePlugin.parseDraft({ ...draft, rankGrades: custom }).rankGrades.map((grade) => grade.id),
    custom.map((grade) => grade.id),
  );
});

test('parseDraft keeps the authored thresholds of a canonical-order ladder', () => {
  const draft = defaultRaceDraft(RACE_ID);
  const thresholds = [0, 10, 20, 30, 40, 50, 60];
  const canonical = RACE_RANK_GRADE_DEFAULTS.map((grade, index) => ({
    ...grade,
    hierarchyPointFrom: thresholds[index],
  }));

  const parsed = racePlugin.parseDraft({ ...draft, rankGrades: canonical });
  assert.deepEqual(
    parsed.rankGrades.map((grade) => grade.id),
    RACE_RANK_GRADE_DEFAULTS.map((grade) => grade.id),
  );
  assert.deepEqual(
    parsed.rankGrades.map((grade) => grade.hierarchyPointFrom),
    thresholds,
  );
  assert.deepEqual(rankGradeErrors(parsed), []);
});

test('validate accepts equal diamond thresholds and rejects a decrease', () => {
  const draft = defaultRaceDraft(RACE_ID);
  assert.equal(draft.rankGrades[5].hierarchyPointFrom, 15000);
  assert.equal(draft.rankGrades[6].hierarchyPointFrom, 15000);
  assert.deepEqual(rankGradeErrors(draft), []);

  const decreased = structuredClone(draft);
  decreased.rankGrades[6].hierarchyPointFrom = 14999;
  const errors = rankGradeErrors(decreased);
  assert.deepEqual(errors.map((issue) => issue.path), ['rankGrades.6.hierarchyPointFrom']);
  assert.match(errors[0].message, /must not be lower than the previous grade \(15000\)/);
});

test('the Diamond minimum defaults to 300 and parses as a positive integer', () => {
  const draft = defaultRaceDraft(RACE_ID);
  assert.equal(draft.diamondSplitMinGroupSize, 300);
  const parsed = (value: unknown) =>
    racePlugin.parseDraft({ ...draft, diamondSplitMinGroupSize: value }).diamondSplitMinGroupSize;
  assert.equal(parsed(25), 25);
  assert.equal(parsed(0), 300);
  assert.equal(parsed(-5), 300);
  assert.equal(parsed(2.5), 300);
  assert.equal(parsed(undefined), 300);
});
