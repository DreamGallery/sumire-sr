// DB sync of the master updater against the dev/test Postgres.
//
//   DATABASE_URL=postgres://idoly:idoly@127.0.0.1:55434/idoly_mu_test npm run test:masterupdater
//
// Every test puts the rows it touched back (an empty sync restores the
// pristine master), because the throwaway DB is shared by the test files.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { DATA_DIR } from '../../config.ts';
import { client, db } from '../../db/client.ts';
import { readStructuredRows, toDbRow } from '../../db/masterTables.ts';
import {
  masterOverrideApplied,
  masterRacePanelReward,
  masterRaceQuest,
} from '../../db/schema.ts';
import { syncMasterOverridesToDb } from './dbSync.ts';
import type { MasterFinalRow } from './spec.ts';

const QUEST_ID = 'race-qt-22-0228-medal';
const QUEST_TABLE = 'RaceQuest';
const INSERT_ID = 'sumire-ovr-test';
const INSERT_RACE_ID = 'sumire-ovr-test-race';

// The set tests resolve the pristine row from the generated phaseA2 master
// data; CI runs without game data, so they skip instead of failing on ENOENT.
const hasMasterData = existsSync(join(DATA_DIR, 'phaseA2', 'out', 'structured', 'RaceQuest.json'));
const masterSkip = hasMasterData ? false : 'generated phaseA2 master data unavailable';

const noop = (): void => {};

let available = true;
try {
  await db.execute(sql`select 1`);
} catch {
  available = false;
}

after(async () => {
  await client.end({ timeout: 5 });
});

function questRows(): Record<string, unknown>[] {
  return readStructuredRows('RaceQuest');
}

function questPristine(id: string): Record<string, unknown> {
  const row = questRows().find((candidate) => candidate.Id === id);
  assert.ok(row, `structured RaceQuest has no ${id}`);
  return row;
}

async function dbQuest(id: string): Promise<Record<string, unknown> | undefined> {
  const rows = await db.select().from(masterRaceQuest).where(eq(masterRaceQuest.Id, id));
  return rows[0];
}

async function dbQuestRewardRow(): Promise<Record<string, unknown> | undefined> {
  const rows = await db
    .select()
    .from(masterRacePanelReward)
    .where(
      and(
        eq(masterRacePanelReward.Id, INSERT_ID),
        eq(masterRacePanelReward.RaceId, INSERT_RACE_ID),
      ),
    );
  return rows[0];
}

async function appliedRows(): Promise<{ tableName: string; keyJson: string; kind: string }[]> {
  const rows = await db
    .select()
    .from(masterOverrideApplied)
    .orderBy(masterOverrideApplied.tableName, masterOverrideApplied.keyJson);
  return rows;
}

function setQuestRow(
  key: string,
  fields: Record<string, unknown>,
): MasterFinalRow & { kind: 'set' } {
  const pristine = questPristine(key);
  return {
    table: QUEST_TABLE,
    key: { Id: key },
    kind: 'set',
    row: { ...pristine, ...fields },
  };
}

function insertRewardRow(): MasterFinalRow & { kind: 'insert' } {
  return {
    table: 'RacePanelReward',
    key: { Id: INSERT_ID, RaceId: INSERT_RACE_ID },
    kind: 'insert',
    row: { Id: INSERT_ID, RaceId: INSERT_RACE_ID, RewardId: 'rd_auto;item;1' },
  };
}

test('a set writes only the overridden columns and an empty sync restores the row', { skip: masterSkip }, async (t) => {
  if (!available) return t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
  const pristine = questPristine(QUEST_ID);
  const otherId = questRows().find((row) => row.Id !== QUEST_ID)!.Id as string;
  const otherBefore = await dbQuest(otherId);
  try {
    const final = setQuestRow(QUEST_ID, {
      MusicId: 'music-ovr-test',
      MusicChartPatternId: 'chart-ovr-test-001',
    });
    const counts = await syncMasterOverridesToDb([final], { log: noop });
    assert.deepEqual(counts, { upserted: 1, restored: 0, deleted: 0, skippedTables: [] });

    const row = await dbQuest(QUEST_ID);
    assert.ok(row);
    assert.equal(row.MusicId, 'music-ovr-test');
    assert.equal(row.MusicChartPatternId, 'chart-ovr-test-001');
    // Everything else, and every other row, stays pristine.
    assert.deepEqual(
      { ...row, MusicId: pristine.MusicId, MusicChartPatternId: pristine.MusicChartPatternId },
      toDbRow(masterRaceQuest, pristine),
    );
    assert.deepEqual(await dbQuest(otherId), otherBefore);

    const applied = await appliedRows();
    assert.deepEqual(applied, [
      { tableName: QUEST_TABLE, keyJson: `{"Id":"${QUEST_ID}"}`, kind: 'set' },
    ]);

    // Empty spec: the row goes back to its pristine value, exactly.
    const restored = await syncMasterOverridesToDb([], { log: noop });
    assert.deepEqual(restored, { upserted: 0, restored: 1, deleted: 0, skippedTables: [] });
    assert.deepEqual(await dbQuest(QUEST_ID), toDbRow(masterRaceQuest, pristine));
    assert.deepEqual(await dbQuest(otherId), otherBefore);
    assert.deepEqual(await appliedRows(), []);
  } finally {
    await syncMasterOverridesToDb([], { log: noop });
  }
});

test('an insert row is added, then deleted when it disappears', async (t) => {
  if (!available) return t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
  try {
    await syncMasterOverridesToDb([insertRewardRow()], { log: noop });
    assert.deepEqual(await dbQuestRewardRow(), {
      Id: INSERT_ID,
      RaceId: INSERT_RACE_ID,
      RewardId: 'rd_auto;item;1',
    });
    assert.deepEqual(await appliedRows(), [
      {
        tableName: 'RacePanelReward',
        keyJson: `{"Id":"${INSERT_ID}","RaceId":"${INSERT_RACE_ID}"}`,
        kind: 'insert',
      },
    ]);

    const counts = await syncMasterOverridesToDb([], { log: noop });
    assert.deepEqual(counts, { upserted: 0, restored: 0, deleted: 1, skippedTables: [] });
    assert.equal(await dbQuestRewardRow(), undefined);
    assert.deepEqual(await appliedRows(), []);
  } finally {
    await syncMasterOverridesToDb([], { log: noop });
  }
});

test('a client-only table is skipped and reported', async (t) => {
  if (!available) return t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
  const logged: string[] = [];
  const counts = await syncMasterOverridesToDb(
    [
      {
        table: 'Tutorial',
        key: { Id: 'sumire-ovr-test-tutorial' },
        kind: 'insert',
        row: { Id: 'sumire-ovr-test-tutorial' },
      },
    ],
    { log: (line) => logged.push(line) },
  );
  assert.deepEqual(counts, { upserted: 0, restored: 0, deleted: 0, skippedTables: ['Tutorial'] });
  assert.ok(
    logged.includes('master overlay: Tutorial is client-only, not synced to Postgres'),
    `expected the client-only note, got ${JSON.stringify(logged)}`,
  );
  assert.deepEqual(await appliedRows(), []);
});

test('applied rows track each sync and a repeat sync is a no-op in effect', { skip: masterSkip }, async (t) => {
  if (!available) return t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
  const final = setQuestRow(QUEST_ID, { MusicId: 'music-ovr-test-repeat' });
  try {
    await syncMasterOverridesToDb([final], { log: noop });
    const firstRow = await dbQuest(QUEST_ID);
    const firstApplied = await appliedRows();
    assert.deepEqual(firstApplied, [
      { tableName: QUEST_TABLE, keyJson: `{"Id":"${QUEST_ID}"}`, kind: 'set' },
    ]);

    const counts = await syncMasterOverridesToDb([final], { log: noop });
    assert.deepEqual(counts, { upserted: 1, restored: 0, deleted: 0, skippedTables: [] });
    assert.deepEqual(await dbQuest(QUEST_ID), firstRow);
    assert.deepEqual(await appliedRows(), firstApplied);
  } finally {
    await syncMasterOverridesToDb([], { log: noop });
  }
});

test('the sync is atomic: a mid-sync failure leaves the DB untouched', { skip: masterSkip }, async (t) => {
  if (!available) return t.skip('dev postgres is not reachable; run `npm run db:migrate` and retry');
  const first = setQuestRow(QUEST_ID, { MusicId: 'music-ovr-test-atomic' });
  try {
    await syncMasterOverridesToDb([first], { log: noop });
    const beforeRow = await dbQuest(QUEST_ID);
    const beforeApplied = await appliedRows();

    // Two changes, then a hook that throws after they were written.
    await assert.rejects(
      syncMasterOverridesToDb([setQuestRow(QUEST_ID, { MusicId: 'music-ovr-test-boom' }), insertRewardRow()], {
        log: noop,
        afterUpsert: () => {
          throw new Error('boom');
        },
      }),
      /boom/,
    );

    assert.deepEqual(await dbQuest(QUEST_ID), beforeRow);
    assert.equal(await dbQuestRewardRow(), undefined);
    assert.deepEqual(await appliedRows(), beforeApplied);
  } finally {
    await syncMasterOverridesToDb([], { log: noop });
  }
});
