// `phaseA2/script/build_master_overlay.py` end-to-end: patch a copy of the real
// master blobs, index them, stay byte-idempotent, and turn off on an empty spec.
//
//   npm run test:masterupdater
//
// Skips when python3/sqlcipher3 or the master data is unavailable.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { DATA_DIR } from '../../config.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { collectRaceMasterOverrides } from '../race/clientMasterOverlay.ts';
import { resolveMasterOverlayBuilder } from './build.ts';
import { collectMasterOverlaySpec, type MasterOverlaySpec } from './spec.ts';

const REPO = join(import.meta.dirname, '..', '..', '..', '..');
const SOURCE = join(DATA_DIR, 'phaseA2');
const SCRIPT = resolveMasterOverlayBuilder();
const PANEL_KEY = 'race-area-005-01:6';
const INLINE_REF = 'rd_auto;stone;;100';

function pythonHasSqlcipher(): boolean {
  const result = spawnSync('python3', ['-c', 'import sqlcipher3.dbapi2'], { stdio: 'ignore' });
  return result.status === 0;
}

const hasPython = pythonHasSqlcipher();
const hasData =
  existsSync(join(SOURCE, 'out', 'manifest.json')) &&
  existsSync(join(SOURCE, 'out', 'tables.json')) &&
  existsSync(join(SOURCE, 'out', 'structured', 'RacePanel.json')) &&
  existsSync(join(SOURCE, 'out', 'structured', 'RaceQuest.json')) &&
  existsSync(join(SOURCE, 'blobs', 'RacePanel')) &&
  existsSync(join(SOURCE, 'blobs', 'RacePanelReward')) &&
  existsSync(join(SOURCE, 'blobs', 'RaceQuest')) &&
  existsSync(join(SOURCE, 'blobs', 'Reward'));
const skip = hasPython && hasData ? false : 'python3/sqlcipher3 or master data unavailable';

const root = mkdtempSync(join(tmpdir(), 'sumire-master-overlay-build-'));
after(() => rmSync(root, { recursive: true, force: true }));

function phaseOf(base: string) {
  const phaseA2 = join(base, 'phaseA2');
  return {
    phaseA2,
    index: join(phaseA2, 'out', 'master_overlay.json'),
    outDir: join(phaseA2, 'blobs_overlay'),
    specPath: join(phaseA2, 'out', 'master_overlay_spec.json'),
  };
}

const main = phaseOf(root);

function copyData(base = main.phaseA2) {
  mkdirSync(join(base, 'out', 'structured'), { recursive: true });
  mkdirSync(join(base, 'blobs'), { recursive: true });
  cpSync(join(SOURCE, 'out', 'manifest.json'), join(base, 'out', 'manifest.json'));
  cpSync(join(SOURCE, 'out', 'tables.json'), join(base, 'out', 'tables.json'));
  for (const table of ['RacePanel', 'RacePanelReward', 'RaceQuest']) {
    cpSync(join(SOURCE, 'out', 'structured', `${table}.json`), join(base, 'out', 'structured', `${table}.json`));
  }
  for (const table of ['RacePanel', 'RacePanelReward', 'RaceQuest', 'Reward']) {
    cpSync(join(SOURCE, 'blobs', table), join(base, 'blobs', table));
  }
}

function readStructured(base: string) {
  const read = (table: string) =>
    JSON.parse(readFileSync(join(base, 'out', 'structured', `${table}.json`), 'utf8')) as Decoded[];
  return {
    racePanels: read('RacePanel'),
    racePanelRewards: read('RacePanelReward'),
    raceQuests: read('RaceQuest'),
  };
}

/** The spec the race source produces for one inline-ref panel, plus a plain
 *  `set` on a RacePanelReward row so the drift check has a non-RacePanel row. */
async function raceSpec(base: string): Promise<MasterOverlaySpec> {
  const { racePanels, racePanelRewards } = readStructured(base);
  const rewardRow = racePanelRewards.find((row) => row.Id !== 'race_rd-gold-1-9')!;
  return collectMasterOverlaySpec([
    {
      name: 'race',
      collect: () => collectRaceMasterOverrides({
        races: [{ raceId: 'race-26-0226', panelRewards: { [PANEL_KEY]: [INLINE_REF] } }],
        racePanels,
        racePanelRewards,
        resolve: async (refs) =>
          refs.map(() => ({ resourceType: 1, resourceId: 'item-gacha_ticket', amount: 1 })),
        rewardExists: async () => true,
      }),
    },
    {
      name: 'probe',
      collect: async () => [{
        kind: 'set',
        table: 'RacePanelReward',
        key: { Id: String(rewardRow.Id), RaceId: String(rewardRow.RaceId) },
        fields: { RewardId: 'rd_auto;gold;;1' },
      }],
    },
  ]);
}

function runBuilder(dataDir = root) {
  return spawnSync('python3', [SCRIPT], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, SUMIRE_DATA_DIR: dataDir },
  });
}

/** Read back the patched rows from the built SQLCipher blobs. */
function readBack(): { panel: string; rewards: string[] } {
  const code = [
    'import base64, json, os, sys',
    'sys.path.insert(0, os.path.dirname(os.environ["SUMIRE_OVERLAY_SCRIPT"]))',
    'import master_blob as mb',
    'base = os.path.join(os.environ["SUMIRE_DATA_DIR"], "phaseA2")',
    'manifest, _ = mb.load_manifest()',
    'index = json.load(open(os.path.join(base, "out", "master_overlay.json")))',
    'packs = {p["type"]: p["fileName"] for p in index["packs"]}',
    'mb.blob_path = lambda table: os.path.join(base, "blobs_overlay", packs[table])',
    '_, _, panels = mb.read_table("RacePanel", manifest)',
    'panel = [d for k, d in panels if k == ("race-area-005-01", 6)][0]',
    '_, _, rewards = mb.read_table("RacePanelReward", manifest)',
    'print(base64.b64encode(bytes(panel)).decode())',
    'print(json.dumps([base64.b64encode(bytes(d)).decode() for _, d in rewards]))',
  ].join('\n');
  const result = spawnSync('python3', ['-c', code], {
    encoding: 'utf8',
    env: { ...process.env, SUMIRE_DATA_DIR: root, SUMIRE_OVERLAY_SCRIPT: SCRIPT },
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  return { panel: lines[0], rewards: JSON.parse(lines[1]) as string[] };
}

test('builds, is byte-idempotent, and turns off on an empty spec', { skip }, async () => {
  copyData();
  const spec = await raceSpec(main.phaseA2);
  writeFileSync(main.specPath, `${JSON.stringify(spec, null, 2)}\n`);

  const first = runBuilder();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /master overlay: built 2 partitions/);

  const built = JSON.parse(readFileSync(main.index, 'utf8')) as {
    specHash: string;
    packs: { type: string; fileName: string; fileSize: number }[];
  };
  assert.equal(built.specHash, spec.specHash);
  assert.deepEqual(built.packs.map((pack) => pack.type).sort(), ['RacePanel', 'RacePanelReward']);
  for (const pack of built.packs) {
    const bytes = readFileSync(join(main.outDir, pack.fileName));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), pack.fileName);
    assert.equal(bytes.length, pack.fileSize);
  }

  const rows = readBack();
  assert.equal(rows.panel, spec.tables.RacePanel[0].data);
  for (const row of spec.tables.RacePanelReward) {
    assert.ok(rows.rewards.includes(row.data), `built blob has RacePanelReward ${JSON.stringify(row.key)}`);
  }
  assert.deepEqual(readdirSync(main.outDir).sort(), built.packs.map((pack) => pack.fileName).sort());

  const indexBefore = readFileSync(main.index);
  const second = runBuilder();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /master overlay: unchanged/);
  assert.deepEqual(readFileSync(main.index), indexBefore);

  writeFileSync(main.specPath, `${JSON.stringify({ specHash: 'empty', tables: {}, sources: {} }, null, 2)}\n`);
  const off = runBuilder();
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /master overlay: no overrides; overlay off/);
  assert.equal(existsSync(main.index), false);
  assert.deepEqual(existsSync(main.outDir) ? readdirSync(main.outDir) : [], []);
});

test('a spec whose originalData drifted from the blob fails', { skip }, async () => {
  const drift = phaseOf(join(root, 'drift'));
  copyData(drift.phaseA2);
  const spec = await raceSpec(drift.phaseA2);
  // The spec claims the pristine master row encodes to something the blob does
  // not contain, so the builder must refuse instead of patching blind.
  const drifted: MasterOverlaySpec = structuredClone(spec);
  drifted.tables.RacePanel[0].originalData = drifted.tables.RacePanel[0].data;
  writeFileSync(drift.specPath, `${JSON.stringify(drifted, null, 2)}\n`);

  const result = runBuilder(join(root, 'drift'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RacePanel .*master row does not match .*encoder drift/);
  assert.equal(existsSync(drift.index), false);
  assert.deepEqual(existsSync(drift.outDir) ? readdirSync(drift.outDir) : [], []);
});

const QUEST_ID = 'race-qt-22-0228-medal';

/** A test-only source that sets fields on one RaceQuest master row. */
function questSpec(base: string, fields: Record<string, unknown>): Promise<MasterOverlaySpec> {
  const { raceQuests } = readStructured(base);
  assert.ok(
    raceQuests.some((row) => row.Id === QUEST_ID),
    `structured master has ${QUEST_ID}`,
  );
  return collectMasterOverlaySpec([
    {
      name: 'probe',
      collect: async () => [
        { kind: 'set', table: 'RaceQuest', key: { Id: QUEST_ID }, fields },
      ],
    },
  ]);
}

test('the drift check covers a set on a non-RacePanel table', { skip }, async () => {
  // A same-value set re-encodes to the pristine row, so the builder's drift
  // check runs against a non-RacePanel table and passes.
  const same = phaseOf(join(root, 'drift-quest'));
  copyData(same.phaseA2);
  const sameSpec = await questSpec(same.phaseA2, { MusicId: 'music-sun-005' });
  const [sameRow] = sameSpec.tables.RaceQuest;
  assert.ok(sameRow.originalData, 'a set row carries the pristine encoding');
  assert.equal(sameRow.data, sameRow.originalData);
  writeFileSync(same.specPath, `${JSON.stringify(sameSpec, null, 2)}\n`);
  const built = runBuilder(join(root, 'drift-quest'));
  assert.equal(built.status, 0, built.stderr);
  assert.match(built.stdout, /master overlay: built 1 partitions/);
  assert.ok(existsSync(same.index));

  // A real change still passes the drift check, then a tampered originalData
  // makes the builder refuse instead of patching blind.
  const changed = phaseOf(join(root, 'drift-quest-changed'));
  copyData(changed.phaseA2);
  const spec = await questSpec(changed.phaseA2, { MusicChartPatternId: 'chart-sun-005-002' });
  const [row] = spec.tables.RaceQuest;
  assert.ok(row.originalData);
  assert.notEqual(row.data, row.originalData);
  writeFileSync(changed.specPath, `${JSON.stringify(spec, null, 2)}\n`);
  const changedBuild = runBuilder(join(root, 'drift-quest-changed'));
  assert.equal(changedBuild.status, 0, changedBuild.stderr);
  assert.match(changedBuild.stdout, /master overlay: built 1 partitions/);
  assert.ok(existsSync(changed.index));

  const tampered: MasterOverlaySpec = structuredClone(spec);
  tampered.tables.RaceQuest[0].originalData = tampered.tables.RaceQuest[0].data;
  const tamperedRoot = join(root, 'drift-quest-tampered');
  const tamperedPhase = phaseOf(tamperedRoot);
  copyData(tamperedPhase.phaseA2);
  writeFileSync(tamperedPhase.specPath, `${JSON.stringify(tampered, null, 2)}\n`);
  const result = runBuilder(tamperedRoot);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /RaceQuest .*master row does not match .*encoder drift/);
  assert.equal(existsSync(tamperedPhase.index), false);
  assert.deepEqual(existsSync(tamperedPhase.outDir) ? readdirSync(tamperedPhase.outDir) : [], []);
});
