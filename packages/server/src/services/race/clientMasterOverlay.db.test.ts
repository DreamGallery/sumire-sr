// Race master overrides against the dev Postgres.
//
//   npm run test:race
//
// Publishes `race-26-0226` with one `panelRewards` override, then collects the
// overlay spec through the same loaders the CLI uses. Skips when the database
// is unreachable, like the other *.db.test.ts files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import '@sumire-sr/protocol/gen/registry.ts';
import { DATA_DIR } from '../../config.ts';
import { client, db } from '../../db/client.ts';
import { masterRaceQuest } from '../../db/masterSchema.ts';
import { drizzleEventStore } from '../events/store.drizzle.ts';
import { isDatabaseUnreachable } from '../../testing/deleteTestPlayers.ts';
import { msgRegistry, decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import {
  rebuildMasterOverlay,
  setMasterOverlayBuilderForTests,
} from '../masterUpdater/build.ts';
import { collectMasterOverlaySpec } from '../masterUpdater/spec.ts';
import { collectRaceOverrides, loadPublishedRaceOverrides } from './clientMasterOverlay.ts';

const RACE_ID = 'race-26-0226';
const PANEL_KEY = 'race-area-005-01:6';
const INLINE_REF = 'rd_auto;stone;;100';
const QUEST_ID = 'race-qt-26-0226-panel-001-001';
const OVERRIDE_SONG = { musicId: 'music-sun-005', chartId: 'chart-sun-005-001' };
const REPO = join(import.meta.dirname, '..', '..', '..', '..');
const OVERLAY_SCRIPT = join(REPO, 'phaseA2', 'script', 'build_master_overlay.py');
const OVERLAY_INDEX = join(DATA_DIR, 'phaseA2', 'out', 'master_overlay.json');

const store = drizzleEventStore();
let available = false;

function pythonHasSqlcipher(): boolean {
  return spawnSync('python3', ['-c', 'import sqlcipher3.dbapi2'], { stdio: 'ignore' }).status === 0;
}

const hasBuilder =
  pythonHasSqlcipher() &&
  existsSync(join(DATA_DIR, 'phaseA2', 'out', 'structured', 'RaceQuest.json')) &&
  existsSync(join(DATA_DIR, 'phaseA2', 'blobs', 'RaceQuest'));
const builderSkip = hasBuilder ? false : 'python3/sqlcipher3 or RaceQuest master blobs unavailable';

// The overlay-spec test reads the generated phaseA2 master data (tables.json
// plus the structured RacePanel/RacePanelReward rows behind the panel keys),
// on top of the dev Postgres. CI has neither, so it skips on missing data
// instead of failing on ENOENT.
const hasMasterData =
  existsSync(join(DATA_DIR, 'phaseA2', 'out', 'tables.json')) &&
  existsSync(join(DATA_DIR, 'phaseA2', 'out', 'structured', 'RacePanel.json')) &&
  existsSync(join(DATA_DIR, 'phaseA2', 'out', 'structured', 'RacePanelReward.json'));
const masterSkip = hasMasterData ? false : 'generated phaseA2 master data unavailable';

before(async () => {
  try {
    await db.execute(sql`select 1`);
    available = true;
  } catch (error) {
    if (!isDatabaseUnreachable(error)) throw error;
  }
});

after(async () => {
  try {
    if (available) await store.deleteDefinition(RACE_ID);
  } catch (error) {
    if (!isDatabaseUnreachable(error)) throw error;
  }
  await client.end({ timeout: 5 });
});

function ready(t: TestContext): boolean {
  if (!available) {
    t.skip('database unreachable');
    return false;
  }
  return true;
}

function decode(msg: string, base64: string): Decoded {
  const shape = msgRegistry.get(msg);
  assert.ok(shape, `registry has ${msg}`);
  return decodeMessage(shape, new Reader(Uint8Array.from(Buffer.from(base64, 'base64'))));
}

test('published panel overrides become a master overlay spec', { skip: masterSkip }, async (t) => {
  if (!ready(t)) return;

  const draft = { raceId: RACE_ID, panelRewards: { [PANEL_KEY]: [INLINE_REF] } };
  await store.deleteDefinition(RACE_ID);
  await store.createDefinition(
    {
      id: RACE_ID,
      kind: 'race',
      title: 'overlay test',
      draft,
      published: draft,
      publishedVersion: 1,
      updatedBy: 'test',
    },
    [],
  );

  try {
    const races = await loadPublishedRaceOverrides();
    const race = races.find((entry) => entry.raceId === RACE_ID);
    assert.ok(race, 'published race is listed');
    assert.deepEqual(race.panelRewards[PANEL_KEY], [INLINE_REF]);

    const spec = await collectMasterOverlaySpec([
      { name: 'race', collect: () => collectRaceOverrides() },
    ]);
    assert.match(spec.specHash, /^[0-9a-f]{64}$/);
    assert.equal(spec.sources.race > 0, true);

    const panels = spec.tables.RacePanel ?? [];
    assert.deepEqual(panels.map((row) => row.key), [{ RaceAreaId: 'race-area-005-01', Number: 6 }]);
    const patched = decode('Solis.Common.Proto.Master.RacePanel', panels[0].data);
    const synthetic = 'sumire-ovr-race-area-005-01-6';
    assert.equal(patched.RacePanelRewardId, synthetic);
    assert.equal(patched.Type, 2);

    // The panel is keyed only by area + number, so every race that shares its
    // original reward id keeps a row under the synthetic id: the override for
    // the published race, the untouched master row for all the others.
    const master = (
      JSON.parse(
        readFileSync(`${DATA_DIR}/phaseA2/out/structured/RacePanelReward.json`, 'utf8'),
      ) as Decoded[]
    )
      .filter((row) => row.Id === 'race_rd-gold-1-9')
      .sort((a, b) => (String(a.RaceId) < String(b.RaceId) ? -1 : 1));
    assert.ok(master.length > 1, 'the panel reward id is shared by several races');
    assert.ok(master.some((row) => row.RaceId === RACE_ID), 'the published race has a master row');

    const panelRewards = spec.tables.RacePanelReward ?? [];
    assert.deepEqual(
      panelRewards.map((row) => row.key),
      master.map((row) => ({ Id: synthetic, RaceId: row.RaceId })),
    );
    for (const [index, row] of panelRewards.entries()) {
      const reward = decode('Solis.Common.Proto.Master.RacePanelReward', row.data);
      const raceId = String(master[index].RaceId);
      assert.equal(reward.Id, synthetic);
      assert.equal(reward.RaceId, raceId);
      assert.equal(reward.RewardId, raceId === RACE_ID ? INLINE_REF : master[index].RewardId);
    }

    assert.equal(spec.tables.Reward, undefined);
  } finally {
    await store.deleteDefinition(RACE_ID);
  }
});

function structuredQuest(questId: string): Decoded {
  const rows = JSON.parse(
    readFileSync(`${DATA_DIR}/phaseA2/out/structured/RaceQuest.json`, 'utf8'),
  ) as Decoded[];
  const row = rows.find((entry) => entry.Id === questId);
  assert.ok(row, `RaceQuest ${questId} is in structured master data`);
  return row;
}

/** Read one RaceQuest row out of the built client blob pack. */
function readOverlayQuest(questId: string, packFile: string): string {
  const code = [
    'import base64, json, os, sys',
    'sys.path.insert(0, os.path.dirname(os.environ["SUMIRE_OVERLAY_SCRIPT"]))',
    'import master_blob as mb',
    'base = os.path.join(os.environ["SUMIRE_DATA_DIR"], "phaseA2")',
    'manifest, _ = mb.load_manifest()',
    'pack = os.environ["SUMIRE_PACK_FILE"]',
    'mb.blob_path = lambda table: os.path.join(base, "blobs_overlay", pack)',
    '_, _, rows = mb.read_table("RaceQuest", manifest)',
    'row = [data for key, data in rows if key == (os.environ["SUMIRE_QUEST_ID"],)][0]',
    'print(base64.b64encode(bytes(row)).decode())',
  ].join('\n');
  const result = spawnSync('python3', ['-c', code], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SUMIRE_DATA_DIR: DATA_DIR,
      SUMIRE_OVERLAY_SCRIPT: OVERLAY_SCRIPT,
      SUMIRE_PACK_FILE: packFile,
      SUMIRE_QUEST_ID: questId,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test(
  'a published VENUS quest song reaches master_RaceQuest and the client overlay',
  { skip: builderSkip },
  async (t) => {
    if (!ready(t)) return;

    const pristine = structuredQuest(QUEST_ID);
    assert.notEqual(String(pristine.MusicId), OVERRIDE_SONG.musicId);

    setMasterOverlayBuilderForTests(undefined);
    const draft = { raceId: RACE_ID, questMusic: { [QUEST_ID]: OVERRIDE_SONG } };
    await store.deleteDefinition(RACE_ID);
    await store.createDefinition(
      {
        id: RACE_ID,
        kind: 'race',
        title: 'overlay song test',
        draft,
        published: draft,
        publishedVersion: 1,
        updatedBy: 'test',
      },
      [],
    );

    try {
      await rebuildMasterOverlay();

      const [applied] = await db
        .select()
        .from(masterRaceQuest)
        .where(eq(masterRaceQuest.Id, QUEST_ID));
      assert.equal(applied?.MusicId, OVERRIDE_SONG.musicId);
      assert.equal(applied?.MusicChartPatternId, OVERRIDE_SONG.chartId);

      const index = JSON.parse(readFileSync(OVERLAY_INDEX, 'utf8')) as {
        packs: { type: string; fileName: string }[];
      };
      const pack = index.packs.find((entry) => entry.type === 'RaceQuest');
      assert.ok(pack, 'the overlay index has a RaceQuest pack');

      const decoded = decode(
        'Solis.Common.Proto.Master.RaceQuest',
        readOverlayQuest(QUEST_ID, pack.fileName),
      );
      assert.equal(decoded.Id, QUEST_ID);
      assert.equal(decoded.MusicId, OVERRIDE_SONG.musicId);
      assert.equal(decoded.MusicChartPatternId, OVERRIDE_SONG.chartId);
    } finally {
      await store.deleteDefinition(RACE_ID);
      await rebuildMasterOverlay();
    }

    const [restored] = await db
      .select()
      .from(masterRaceQuest)
      .where(eq(masterRaceQuest.Id, QUEST_ID));
    assert.equal(restored?.MusicId, pristine.MusicId);
    assert.equal(restored?.MusicChartPatternId, pristine.MusicChartPatternId);
  },
);
