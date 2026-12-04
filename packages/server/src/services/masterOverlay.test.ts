// Master:Get / blob-route master overlay advertisement.
// Pure unit tests: a temp DATA_DIR supplies the manifest and overlay index.
//
//   node --test src/services/masterOverlay.test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const VERSION = 'master-version-1';
const root = mkdtempSync(join(tmpdir(), 'sumire-master-overlay-'));
after(() => rmSync(root, { recursive: true, force: true }));

mkdirSync(join(root, 'phaseA2', 'out'), { recursive: true });
mkdirSync(join(root, 'phaseA2', 'blobs_overlay'), { recursive: true });
writeFileSync(join(root, 'phaseA2', 'out', 'manifest.json'), JSON.stringify({
  version: VERSION,
  partitions: [
    {
      type: 'Card',
      fileName: 'aa',
      fileSize: 4096,
      cryptoKey: 'card-key',
      downloadUrl: 'https://climaster.game-idolypride.jp/Card/aa',
    },
    {
      type: 'RacePanel',
      fileName: 'bb',
      fileSize: 339968,
      cryptoKey: 'race-key',
      downloadUrl: 'https://climaster.game-idolypride.jp/RacePanel/bb',
    },
  ],
}));
const INDEX_PATH = join(root, 'phaseA2', 'out', 'master_overlay.json');

// Set before importing master.ts, which resolves DATA_DIR at import time.
process.env.SUMIRE_DATA_DIR = root;

const { getHandler } = await import('./handlers.ts');
const { MASTER_PROBE_DIR } = await import('./master.ts');
const { config } = await import('../config.ts');
const { MASTER_OVERLAY_DIR, loadMasterOverlay, masterOverlayBlobPath, resetMasterOverlayCache } =
  await import('./masterOverlay.ts');

type LogEntry = { fields: unknown; message: string };
const logs: LogEntry[] = [];
const ctx = () => ({ fastifyReq: { log: { info: (fields: unknown, message: string) => logs.push({ fields, message }) } } }) as any;
const masterGet = async () => (await getHandler('Master:Get')(ctx())) as any;

function writeIndex(specHash: string, fileName = 'dd', fileSize = 99) {
  mkdirSync(MASTER_OVERLAY_DIR, { recursive: true });
  writeFileSync(join(MASTER_OVERLAY_DIR, fileName), Buffer.alloc(fileSize));
  writeFileSync(INDEX_PATH, JSON.stringify({
    specHash,
    packs: [{ type: 'RacePanel', fileName, fileSize }],
  }));
  resetMasterOverlayCache();
}

function captureWarnings<T>(run: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    return { result: run(), warnings };
  } finally {
    console.warn = original;
  }
}

test('no overlay index: Master:Get is unchanged', async () => {
  delete process.env.SUMIRE_MASTER_OVERLAY;
  assert.equal(loadMasterOverlay(), null);
  const res = await masterGet();
  assert.equal(res.MasterTag.Version, VERSION);
  assert.deepEqual(res.MasterTag.MasterTagPacks.map((pack: any) => pack.Type), ['Card', 'RacePanel']);
  assert.equal(res.MasterTag.MasterTagPacks[1].FileName, 'bb');
  assert.equal(logs.length, 0);
});

test('an overlay swaps the pack and versions the master', async () => {
  delete process.env.SUMIRE_MASTER_OVERLAY;
  const baseline = await masterGet();
  writeIndex('hash-1');
  logs.length = 0;

  const res = await masterGet();
  const packs = res.MasterTag.MasterTagPacks;
  assert.equal(packs[0].Type, 'Card');
  assert.equal(packs[0].FileName, 'aa');
  assert.deepEqual(packs[1], {
    __msg: 'Solis.Common.Proto.Transaction.MasterTagPack',
    Type: 'RacePanel',
    FileName: 'dd',
    FileSize: 99,
    CryptoKey: 'race-key',
    DownloadUrl: `${config.publicBaseUrl}/master/RacePanel/dd`,
  });
  assert.equal(
    res.MasterTag.Version,
    createHash('sha256').update(`${VERSION}:master-overlay:hash-1`).digest('hex'),
  );
  assert.deepEqual(logs, [
    { fields: { partitions: ['RacePanel'] }, message: 'master overlay: advertising' },
  ]);

  // Byte-for-byte comparison with the same response when the overlay is off.
  process.env.SUMIRE_MASTER_OVERLAY = '0';
  try {
    assert.deepEqual(await masterGet(), baseline);
  } finally {
    delete process.env.SUMIRE_MASTER_OVERLAY;
  }
});

test('SUMIRE_RACE_OVERLAY=0 still switches the overlay off', async () => {
  writeIndex('hash-alias');
  process.env.SUMIRE_RACE_OVERLAY = '0';
  try {
    assert.equal(loadMasterOverlay(), null);
    const res = await masterGet();
    assert.equal(res.MasterTag.Version, VERSION);
  } finally {
    delete process.env.SUMIRE_RACE_OVERLAY;
  }
});

test('a missing index after the cache was filled reports no overlay', async () => {
  unlinkSync(INDEX_PATH);
  resetMasterOverlayCache();
  assert.equal(loadMasterOverlay(), null);
  const res = await masterGet();
  assert.equal(res.MasterTag.Version, VERSION);
});

test('masterOverlayBlobPath resolves only advertised type/file pairs', async () => {
  writeIndex('hash-2', 'ee');
  const overlay = loadMasterOverlay();
  assert.ok(overlay);
  assert.equal(masterOverlayBlobPath('RacePanel', 'ee', { overlay, dir: MASTER_OVERLAY_DIR }), join(MASTER_OVERLAY_DIR, 'ee'));
  assert.equal(masterOverlayBlobPath('RacePanel', 'bb', { overlay, dir: MASTER_OVERLAY_DIR }), null);
  assert.equal(masterOverlayBlobPath('Reward', 'ee', { overlay, dir: MASTER_OVERLAY_DIR }), null);
  assert.equal(masterOverlayBlobPath('RacePanel', 'ee', { overlay: null }), null);
});

test('a missing overlay blob turns the overlay off and warns once', async () => {
  delete process.env.SUMIRE_MASTER_OVERLAY;
  writeIndex('hash-3', 'ee');
  unlinkSync(join(MASTER_OVERLAY_DIR, 'ee'));
  const { result, warnings } = captureWarnings(() => [loadMasterOverlay(), loadMasterOverlay()]);
  resetMasterOverlayCache();
  assert.deepEqual(result, [null, null]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /RacePanel blob .*ee is missing; overlay off/);
});

test('a size mismatch turns the overlay off and warns', async () => {
  delete process.env.SUMIRE_MASTER_OVERLAY;
  writeIndex('hash-4', 'ff', 10);
  writeFileSync(join(MASTER_OVERLAY_DIR, 'ff'), Buffer.alloc(11));
  resetMasterOverlayCache();
  const { result, warnings } = captureWarnings(() => loadMasterOverlay());
  resetMasterOverlayCache();
  assert.equal(result, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /RacePanel blob .*ff is 11 bytes, index says 10; overlay off/);
});

test('an overlay and the RaidQuest probe chain the Version', async () => {
  delete process.env.SUMIRE_MASTER_OVERLAY;
  writeIndex('hash-5', 'dd');
  const probe = {
    type: 'RaidQuest',
    fileName: 'ff',
    fileSize: 45056,
    cryptoKey: 'probe-key',
    downloadUrl: 'https://climaster.game-idolypride.jp/RaidQuest/ff',
  };
  mkdirSync(MASTER_PROBE_DIR, { recursive: true });
  writeFileSync(join(MASTER_PROBE_DIR, 'RaidQuest.json'), JSON.stringify(probe));

  process.env.SUMIRE_MASTER_PROBE_RAIDQUEST = '1';
  try {
    const res = await masterGet();
    const overlayVersion = createHash('sha256').update(`${VERSION}:master-overlay:hash-5`).digest('hex');
    assert.equal(
      res.MasterTag.Version,
      createHash('sha256').update(`${overlayVersion}:probe-raidquest`).digest('hex'),
    );
    const packs = res.MasterTag.MasterTagPacks;
    assert.deepEqual(packs.map((pack: any) => pack.Type), ['Card', 'RacePanel', 'RaidQuest']);
    assert.equal(packs[1].FileName, 'dd');
    assert.equal(packs[2].FileName, probe.fileName);
  } finally {
    delete process.env.SUMIRE_MASTER_PROBE_RAIDQUEST;
  }
});
