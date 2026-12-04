// In-process master overlay rebuild: coalescing, the env off switch, cache
// reset and error propagation. Pure unit tests with an injected builder: no
// database, no python.
//
//   node --test src/services/masterUpdater/build.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';
import { loadMasterOverlay, resetMasterOverlayCache } from '../masterOverlay.ts';
import {
  flushPendingLine,
  rebuildMasterOverlay,
  setMasterOverlayBuilderForTests,
  splitCompleteLines,
} from './build.ts';

const envNames = ['SUMIRE_MASTER_OVERLAY', 'SUMIRE_RACE_OVERLAY'] as const;
let previousEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  previousEnv = {};
  for (const name of envNames) {
    previousEnv[name] = process.env[name];
    delete process.env[name];
  }
  resetMasterOverlayCache();
});

afterEach(() => {
  setMasterOverlayBuilderForTests(undefined);
  for (const name of envNames) {
    const previous = previousEnv[name];
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
  resetMasterOverlayCache();
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('SUMIRE_MASTER_OVERLAY=0 skips the builder entirely', async () => {
  process.env.SUMIRE_MASTER_OVERLAY = '0';
  let calls = 0;
  setMasterOverlayBuilderForTests(async () => {
    calls += 1;
  });

  await rebuildMasterOverlay();
  assert.equal(calls, 0);
});

test('SUMIRE_RACE_OVERLAY=0 still switches the overlay off', async () => {
  process.env.SUMIRE_RACE_OVERLAY = '0';
  let calls = 0;
  setMasterOverlayBuilderForTests(async () => {
    calls += 1;
  });

  await rebuildMasterOverlay();
  assert.equal(calls, 0);
});

test('concurrent calls coalesce into one rerun and clear the overlay cache', async () => {
  // Prime the per-process cache with an overlay we then make impossible to read.
  const root = mkdtempSync(join(tmpdir(), 'sumire-master-overlay-build-'));
  try {
    const indexPath = join(root, 'master_overlay.json');
    const blob = join(root, 'bb');
    writeFileSync(blob, 'spec');
    writeFileSync(
      indexPath,
      JSON.stringify({ specHash: 'cached', packs: [{ type: 'RacePanel', fileName: 'bb', fileSize: 4 }] }),
    );
    assert.notEqual(loadMasterOverlay({ indexPath, dir: root }), null, 'cache is primed');
    unlinkSync(indexPath);

    const gate = deferred();
    let calls = 0;
    setMasterOverlayBuilderForTests(async () => {
      calls += 1;
      if (calls === 1) await gate.promise;
    });

    const first = rebuildMasterOverlay();
    assert.equal(calls, 1, 'first call starts the builder immediately');
    const second = rebuildMasterOverlay();
    const third = rebuildMasterOverlay();
    assert.equal(calls, 1, 'queued calls wait for the running build');

    gate.resolve();
    await Promise.all([first, second, third]);

    assert.equal(calls, 2, 'one queued rerun shared by every waiter');
    assert.equal(
      loadMasterOverlay({ indexPath, dir: root }),
      null,
      'the cache was cleared, so the missing index is re-read',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a builder rejection propagates to the caller', async () => {
  setMasterOverlayBuilderForTests(async () => {
    throw new Error('overlay builder exploded');
  });

  await assert.rejects(rebuildMasterOverlay(), /overlay builder exploded/);
});

// --- line buffering ---------------------------------------------------------
//
// The child's output is split per stream into complete lines only: a chunk that
// ends mid-line must not log half a line, and the unterminated tail is flushed
// once the child closes.

test('splitCompleteLines holds back a line split across chunks', () => {
  const first = splitCompleteLines('', 'master overlay: ra');
  assert.deepEqual(first.lines, []);
  assert.equal(first.pending, 'master overlay: ra');

  const second = splitCompleteLines(first.pending, 'ce 2 override(s)\nmaster o');
  assert.deepEqual(second.lines, ['master overlay: race 2 override(s)']);
  assert.equal(second.pending, 'master o');

  const third = splitCompleteLines(second.pending, 'verlay: unchanged\n');
  assert.deepEqual(third.lines, ['master overlay: unchanged']);
  assert.equal(third.pending, '');
});

test('splitCompleteLines handles a CRLF split across chunks and drops blank lines', () => {
  const first = splitCompleteLines('', 'a\r');
  assert.deepEqual(first.lines, [], 'a lone trailing CR is not a complete line');
  assert.equal(first.pending, 'a\r');

  const second = splitCompleteLines(first.pending, '\n\nb');
  assert.deepEqual(second.lines, ['a']);
  assert.equal(second.pending, 'b');
});

test('flushPendingLine emits the unterminated tail once', () => {
  assert.equal(flushPendingLine(''), undefined);
  assert.equal(flushPendingLine('overlay off'), 'overlay off');
  assert.equal(flushPendingLine('overlay off\r'), 'overlay off');
});
