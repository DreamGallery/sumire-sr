// Synthetic race bots: deterministic pace over the race window, monotonic in
// `now`, and a disabled/missing config yields no bots at all.
//
//   node --test src/services/race/bots.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { isRaceBotId, raceBotEntries, capRaceBots, fnv1a32 } from './bots.ts';
import type { RaceBot } from './bots.ts';
import type { RaceBotConfig } from './types.ts';

const RACE_ID = 'race-26-0226';
const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 1, 26, 4, 0, 0);
const END = START + 14 * DAY_MS;

const WINDOW = { startTime: START, endTime: END };

function config(patch: Partial<RaceBotConfig> = {}): RaceBotConfig {
  return {
    enabled: true,
    count: 8,
    minPanelsPerDay: 20,
    maxPanelsPerDay: 120,
    names: [],
    ...patch,
  };
}

test('undefined or disabled config generates no bots', () => {
  assert.deepEqual(raceBotEntries(RACE_ID, undefined, WINDOW, START), []);
  assert.deepEqual(raceBotEntries(RACE_ID, config({ enabled: false }), WINDOW, START), []);
  assert.deepEqual(raceBotEntries(RACE_ID, config({ count: 0 }), WINDOW, START), []);
});

test('bot ids carry the known prefix', () => {
  const bots = raceBotEntries(RACE_ID, config(), WINDOW, START + DAY_MS);
  assert.ok(bots.length > 0);
  for (const bot of bots) {
    assert.equal(isRaceBotId(bot.id), true);
    assert.equal(isRaceBotId(bot.userId), false);
  }
  assert.equal(isRaceBotId('player-1'), false);
});

test('generation is deterministic', () => {
  const now = START + 3 * DAY_MS + 1234;
  assert.deepEqual(
    raceBotEntries(RACE_ID, config(), WINDOW, now),
    raceBotEntries(RACE_ID, config(), WINDOW, now),
  );
  // A different race id reseeds every bot.
  assert.notDeepEqual(
    raceBotEntries(RACE_ID, config(), WINDOW, now),
    raceBotEntries('race-26-0305', config(), WINDOW, now),
  );
});

test('clearPanelCount never decreases as now advances', () => {
  const bots = config();
  let previous: number[] | null = null;
  for (let hour = 0; hour <= 15 * 24; hour += 1) {
    const counts = raceBotEntries(RACE_ID, bots, WINDOW, START + hour * 3_600_000).map(
      (bot) => bot.clearPanelCount,
    );
    if (previous !== null) {
      counts.forEach((count, index) => {
        assert.ok(count >= (previous as number[])[index]!, `bot ${index} went backwards`);
      });
    }
    previous = counts;
  }
});

test('no progress before the start, frozen after the end', () => {
  const bots = config();
  assert.deepEqual(
    raceBotEntries(RACE_ID, bots, WINDOW, START - DAY_MS).map((bot) => bot.clearPanelCount),
    new Array(bots.count).fill(0),
  );
  const atEnd = raceBotEntries(RACE_ID, bots, WINDOW, END);
  assert.deepEqual(raceBotEntries(RACE_ID, bots, WINDOW, END + 10 * DAY_MS), atEnd);
  assert.ok(atEnd.every((bot) => bot.clearPanelCount > 0));
});

test('honours count and keeps names unique past the name list length', () => {
  assert.equal(raceBotEntries(RACE_ID, config({ count: 5 }), WINDOW, START + DAY_MS).length, 5);

  const many = raceBotEntries(
    RACE_ID,
    config({ count: 400, names: ['Alpha', 'Beta'] }),
    WINDOW,
    START + DAY_MS,
  );
  assert.equal(many.length, 400);
  assert.equal(new Set(many.map((bot) => bot.name)).size, 400);
  assert.deepEqual(
    many.slice(0, 4).map((bot) => bot.name),
    ['Alpha', 'Beta', 'Alpha 2', 'Beta 2'],
  );
});

test('empty names name the bots after the idol list with that idol character id', () => {
  const idols = [
    { id: 'char-ai', name: 'Ai' },
    { id: 'char-kana', name: 'Kana' },
    { id: 'char-mei', name: 'Mei' },
  ];
  const now = START + DAY_MS;
  const bots = raceBotEntries(RACE_ID, config({ count: 3 }), WINDOW, now, idols);
  const offset = fnv1a32(RACE_ID) % idols.length;
  bots.forEach((bot, index) => {
    const idol = idols[(offset + index) % idols.length]!;
    assert.equal(bot.name, idol.name);
    assert.equal(bot.characterId, idol.id);
  });
  // Deterministic for the same race and idol list.
  assert.deepEqual(bots, raceBotEntries(RACE_ID, config({ count: 3 }), WINDOW, now, idols));
});

test('idol mode keeps pace and levels identical to custom names', () => {
  const idols = [
    { id: 'char-ai', name: 'Ai' },
    { id: 'char-kana', name: 'Kana' },
  ];
  const now = START + DAY_MS;
  const idolBots = raceBotEntries(RACE_ID, config({ count: 4 }), WINDOW, now, idols);
  const customBots = raceBotEntries(
    RACE_ID,
    config({ count: 4, names: ['Alpha', 'Beta'] }),
    WINDOW,
    now,
  );
  const draws = (bots: { id: string; managerLevel: number; displayCharacterIndex: number; clearPanelCount: number }[]) =>
    bots.map((bot) => [bot.id, bot.managerLevel, bot.displayCharacterIndex, bot.clearPanelCount]);
  assert.deepEqual(draws(idolBots), draws(customBots));
});

test('idol mode suffixes repeats past the idol list length', () => {
  const idols = [
    { id: 'char-ai', name: 'Ai' },
    { id: 'char-kana', name: 'Kana' },
    { id: 'char-mei', name: 'Mei' },
  ];
  const bots = raceBotEntries(RACE_ID, config({ count: 7 }), WINDOW, START + DAY_MS, idols);
  const offset = fnv1a32(RACE_ID) % idols.length;
  assert.equal(bots.length, 7);
  bots.forEach((bot, index) => {
    const idol = idols[(offset + index) % idols.length]!;
    assert.equal(bot.characterId, idol.id);
    const expected =
      index >= idols.length
        ? `${idol.name} ${Math.floor(index / idols.length) + 1}`
        : idol.name;
    assert.equal(bot.name, expected);
  });
  assert.equal(new Set(bots.map((bot) => bot.name)).size, 7);
});

test('empty names with no idols fall back to Bot N handles', () => {
  const bots = raceBotEntries(RACE_ID, config({ count: 3 }), WINDOW, START + DAY_MS);
  assert.deepEqual(
    bots.map((bot) => bot.name),
    ['Bot 1', 'Bot 2', 'Bot 3'],
  );
  assert.ok(bots.every((bot) => bot.characterId === undefined));
});

test('custom names keep the seeded rotation and carry no character id', () => {
  const idols = [{ id: 'char-ai', name: 'Ai' }];
  const bots = raceBotEntries(
    RACE_ID,
    config({ count: 4, names: ['Alpha', 'Beta'] }),
    WINDOW,
    START + DAY_MS,
    idols,
  );
  assert.deepEqual(
    bots.map((bot) => bot.name),
    ['Alpha', 'Beta', 'Alpha 2', 'Beta 2'],
  );
  assert.ok(bots.every((bot) => bot.characterId === undefined));
});

test('clearPanelCount scales with the configured pace band', () => {
  const now = START + 7 * DAY_MS;
  const slow = raceBotEntries(
    RACE_ID,
    config({ minPanelsPerDay: 10, maxPanelsPerDay: 20 }),
    WINDOW,
    now,
  );
  const fast = raceBotEntries(
    RACE_ID,
    config({ minPanelsPerDay: 100, maxPanelsPerDay: 200 }),
    WINDOW,
    now,
  );
  const total = (bots: { clearPanelCount: number }[]): number =>
    bots.reduce((sum, bot) => sum + bot.clearPanelCount, 0);
  assert.ok(total(fast) > total(slow));
  // Every bot of the faster band clears at least the slow band's minimum pace.
  assert.ok(fast.every((bot) => bot.clearPanelCount >= 7 * 10));
});

test('manager levels stay in range and the seeded character index is stable', () => {
  const bots = raceBotEntries(RACE_ID, config({ count: 60 }), WINDOW, START + DAY_MS);
  for (const bot of bots) {
    assert.ok(Number.isInteger(bot.managerLevel));
    assert.ok(bot.managerLevel >= 20 && bot.managerLevel <= 200);
    assert.ok(Number.isInteger(bot.displayCharacterIndex));
    assert.ok(bot.displayCharacterIndex >= 0);
  }
  assert.ok(new Set(bots.map((bot) => bot.managerLevel)).size > 1);
});

// --- capRaceBots ------------------------------------------------------------
//
// The cap keeps the real board readable: bots may never reach the real leader,
// and while the real top (2 or 3 players) is close every bot stays strictly
// below it. The staircase walks the bots from the highest raw count and clamps
// each one to a ceiling that drops by one per capped bot.

/** A bot with just the fields `capRaceBots` reads. */
function makeBot(index: number, clearPanelCount: number): RaceBot {
  return {
    id: `racebot:${RACE_ID}:${index}`,
    userId: `racebot-${index}`,
    name: `Bot ${index + 1}`,
    managerLevel: 50,
    displayCharacterIndex: index,
    clearPanelCount,
  };
}

const countsOf = (bots: readonly RaceBot[]): number[] => bots.map((bot) => bot.clearPanelCount);

test('cap: no real players leaves the bots unchanged', () => {
  const bots = [makeBot(0, 150), makeBot(1, 0), makeBot(2, 50)];
  const out = capRaceBots([], bots);
  assert.deepEqual(countsOf(out), [150, 0, 50]);
  assert.deepEqual(out, bots);
});

test('cap: real players all at 0 hide every bot', () => {
  const bots = [makeBot(0, 150), makeBot(1, 50)];
  assert.deepEqual(capRaceBots([0, 0, 0], bots), []);
});

test('cap: the staircase clamps high bots and keeps the original order', () => {
  const bots = [makeBot(0, 150), makeBot(1, 120), makeBot(2, 99), makeBot(3, 50)];
  // R1 = 100 → cap 99. Sorted raw 150, 120, 99, 50 walk 99, 98, 97, 50.
  const out = capRaceBots([100], bots);
  assert.deepEqual(countsOf(out), [99, 98, 97, 50]);
  // Original array order, not staircase order.
  assert.deepEqual(
    out.map((bot) => bot.id),
    bots.map((bot) => bot.id),
  );
});

test('cap: a close top three lowers the cap to R3 - 1', () => {
  // 200 - 182 = 18 <= max(20, 30) → close.
  const out = capRaceBots([182, 200, 190], [makeBot(0, 500)]);
  assert.deepEqual(countsOf(out), [181]);
});

test('cap: a wide top three stays just below the leader', () => {
  // 300 - 100 = 200 > max(20, 45) → not close.
  const out = capRaceBots([300, 200, 100], [makeBot(0, 1000)]);
  assert.deepEqual(countsOf(out), [299]);
});

test('cap: a gap exactly equal to the close gap counts as close', () => {
  // R1 = 200 → closeGap = max(20, 30) = 30; the gap is exactly 30.
  const out = capRaceBots([200, 185, 170], [makeBot(0, 500)]);
  assert.deepEqual(countsOf(out), [169]);
});

test('cap: small boards use the 20-panel floor', () => {
  // 50 - 31 = 19 <= 20 → close.
  assert.deepEqual(countsOf(capRaceBots([50, 40, 31], [makeBot(0, 500)])), [30]);
  // 50 - 29 = 21 > 20 → not close.
  assert.deepEqual(countsOf(capRaceBots([50, 40, 29], [makeBot(0, 500)])), [49]);
});

test('cap: two real players use the R2 - 1 rule when close', () => {
  assert.deepEqual(countsOf(capRaceBots([100, 85], [makeBot(0, 500)])), [84]);
  assert.deepEqual(countsOf(capRaceBots([100, 50], [makeBot(0, 500)])), [99]);
});

test('cap: the staircase stops at 0 and drops the capped bots below it', () => {
  // R1 = 2 → cap 1. Three 10-panel bots walk 1, 0, -1; the last two drop.
  const out = capRaceBots([2], [makeBot(0, 10), makeBot(1, 10), makeBot(2, 10)]);
  assert.deepEqual(countsOf(out), [1]);
  assert.equal(out[0]!.id, makeBot(0, 10).id);
});

test('cap: zero-panel real players are ignored for R1..R3', () => {
  // [0, 0, 120] → R1 = 120, only one counted player → cap 119.
  assert.deepEqual(countsOf(capRaceBots([0, 0, 120], [makeBot(0, 500)])), [119]);
  // The two zeros do not make the board "close" via an R3 of 0.
  assert.deepEqual(countsOf(capRaceBots([0, 120, 0], [makeBot(0, 500)])), [119]);
});

test('cap: uncapped bots keep their raw count, including 0', () => {
  const bots = [makeBot(0, 5), makeBot(1, 0)];
  assert.deepEqual(countsOf(capRaceBots([100], bots)), [5, 0]);
});

test('cap: the inputs are not mutated', () => {
  const realCounts = [120, 100, 90];
  const bots = [makeBot(0, 500), makeBot(1, 110), makeBot(2, 20)];
  const before = JSON.stringify({ realCounts, bots });
  capRaceBots(realCounts, bots);
  assert.equal(JSON.stringify({ realCounts, bots }), before);
});
