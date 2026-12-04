// Race persistence tests: the `RaceState:<raceId>` / `RaceDecks:<raceId>`
// singletons against the configured Postgres. Skips (with a message) when the
// database is unreachable so the pure suites still run without a server.
//
//   node --test src/services/race/state.db.test.ts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { client, db } from '../../db/client.ts';
import { deleteTestPlayers } from '../../testing/deleteTestPlayers.ts';
import {
  loadRaceDecks,
  loadRaceState,
  markRaceInitialLogin,
  normalizeRaceState,
  saveRaceDeck,
  saveRaceState,
} from './state.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';

// Not a published race: the dev server's payout timer settles every published
// race each minute and would write payout markers and gifts for this player
// (its state looks eligible), racing the cleanup below. The persistence code
// under test only uses the id as a key.
const RACE_ID = 'race-state-db-test';
const accountId = `test-race-${randomUUID()}`;
const playerId = `test-race-player-${randomUUID()}`;

let available: boolean | null = null;

async function dbAvailable(): Promise<boolean> {
  if (available !== null) return available;
  try {
    await db.execute(sql`select 1`);
    available = true;
  } catch {
    available = false;
  }
  return available;
}

after(async () => {
  try {
    if (await dbAvailable()) {
      await deleteTestPlayers([playerId], [accountId]);
    }
  } finally {
    // Always close the pool: an open postgres.js client keeps `node --test` alive.
    await client.end({ timeout: 5 });
  }
});

async function createPlayer(t: { skip: (message: string) => void }): Promise<boolean> {
  if (!(await dbAvailable())) {
    t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
    return false;
  }
  await db.execute(sql`
    insert into accounts (id, display_name) values (${accountId}, 'race test')
    on conflict (id) do nothing
  `);
  await db.execute(sql`
    insert into players (id, account_id, name) values (${playerId}, ${accountId}, 'race test')
    on conflict (id) do nothing
  `);
  return true;
}

test('race state persists and the initial-login flag flips once', async (t) => {
  if (!(await createPlayer(t))) return;
  const empty = await loadRaceState(playerId, RACE_ID);
  assert.equal(empty.initialized, false);
  assert.equal(empty.panelNumber, 0);

  assert.equal(markRaceInitialLogin(empty), true);
  empty.areaIndex = 2;
  empty.panelNumber = 7;
  empty.totalClearPanelCount = 6;
  empty.pendingVenus = true;
  empty.currentLivePanelScore = 12345;
  empty.liveBonuses['race_live_bonus-active_skill_score_multiply'] = 2;
  empty.medalsSpentOnBonuses = 4000;
  empty.cardCoolTimes['card-1'] = 1_800_000_000_000;
  empty.areaQuestClear['race-qt-26-0226-pt'] = 3;
  empty.areaQuestTierReachedAt.pt = { '3': 1_700_000_000_000 };
  empty.areaQuestHighScore['race-qt-26-0226-pt'] = { '2': 70000 };
  empty.lastActivityReceiveMs = 1_700_000_000_000;
  empty.difficultyNumber = 4;
  empty.rankGradeId = 'race_rank_grade-gold';
  empty.readStoryEpisodes = [1, 2];
  await saveRaceState(playerId, RACE_ID, empty);

  const loaded = await loadRaceState(playerId, RACE_ID);
  assert.deepEqual(loaded, empty);
  assert.equal(markRaceInitialLogin(loaded), false);
});

test('a state stored before the VENUS grade freeze loads with no rank grade', () => {
  const old = normalizeRaceState({ initialized: true, difficultyNumber: 6 } as unknown as Decoded);
  assert.equal(old.rankGradeId, null);
  assert.equal(old.difficultyNumber, 6);
});

test('saveRaceDeck then loadRaceDecks round-trips the stored deck', async (t) => {
  if (!(await createPlayer(t))) return;
  const before = await loadRaceDecks(playerId, RACE_ID);
  assert.deepEqual(before, { decks: [], positions: [] });

  await saveRaceDeck(
    playerId,
    RACE_ID,
    {
      Number: 2,
      Name: 'race deck',
      Positions: [
        { Number: 2, Position: 1, CardId: 'card-a', Part1AccessoryId: 'acce-1', PhotoIds: ['photo-1'] },
        { Number: 2, Position: 2, CardId: 'card-b' },
        { Number: 2, Position: 3, CardId: '' },
      ],
    },
    db,
  );

  const after_ = await loadRaceDecks(playerId, RACE_ID);
  assert.deepEqual(after_.decks, [{ Number: 2, Name: 'race deck' }]);
  assert.equal(after_.positions.length, 2);
  assert.deepEqual(
    after_.positions.map((position) => [position.Number, position.Position, position.CardId]),
    [
      [2, 1, 'card-a'],
      [2, 2, 'card-b'],
    ],
  );
  assert.equal(after_.positions[0].Part1AccessoryId, 'acce-1');
  assert.deepEqual(after_.positions[0].PhotoIds, ['photo-1']);

  // Saving the same deck number replaces it instead of appending.
  await saveRaceDeck(
    playerId,
    RACE_ID,
    { Number: 2, Name: 'renamed', Positions: [{ Number: 2, Position: 1, CardId: 'card-c' }] },
    db,
  );
  const replaced = await loadRaceDecks(playerId, RACE_ID);
  assert.deepEqual(replaced.decks, [{ Number: 2, Name: 'renamed' }]);
  assert.deepEqual(
    replaced.positions.map((position) => position.CardId),
    ['card-c'],
  );
});
