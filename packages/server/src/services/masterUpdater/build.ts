// Build pipeline for the client-side master overlay.
//
// Collects the override spec from the registered sources into
// `phaseA2/out/master_overlay_spec.json`, then runs
// `phaseA2/script/build_master_overlay.py`, which copies the touched master
// SQLCipher partitions and rewrites the affected rows under
// `phaseA2/blobs_overlay/`.
//
// `rebuildMasterOverlay` is the in-process entry point the admin publish /
// rollback / delete path calls before reloading the event registry, so the
// relogin prompt that follows already advertises the new client master.
//
// See `docs/design/master-updater.md`.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DATA_DIR } from '../../config.ts';
import { resetMasterOverlayCache } from '../masterOverlay.ts';
import { dbSyncSummaryLine, syncMasterOverridesToDb } from './dbSync.ts';
import { exportMasterOverlaySpec, type MasterOverlaySpec } from './spec.ts';

const REPO = resolve(import.meta.dirname, '..', '..', '..', '..');
const PYTHON = process.env.SUMIRE_SQLCIPHER_PYTHON || 'python3';

/**
 * Locate `build_master_overlay.py`. `SUMIRE_MASTER_OVERLAY_BUILDER` wins when set;
 * otherwise the first existing candidate (private layout, then public layout).
 * When neither exists the private path is returned so the error names it.
 */
export function resolveMasterOverlayBuilder(): string {
  const override = process.env.SUMIRE_MASTER_OVERLAY_BUILDER;
  if (override) return override;
  const candidates = [
    resolve(import.meta.dirname, '..', '..', '..', '..', 'phaseA2', 'script', 'build_master_overlay.py'),
    resolve(import.meta.dirname, '..', '..', '..', '..', '..', 'toolchain', 'script', 'build_master_overlay.py'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export type MasterOverlayBuildStatus = 'built' | 'unchanged' | 'off';

export interface BuildMasterOverlayOptions {
  /** Receives the summary line and every stdout/stderr line of the builder. */
  log?: (line: string) => void;
}

/** `master overlay: race 3 override(s)`; names come from the spec's source counts. */
function summaryLine(spec: MasterOverlaySpec): string {
  const counts = Object.entries(spec.sources).filter(([, count]) => count > 0);
  if (counts.length === 0) return 'master overlay: no overrides';
  return `master overlay: ${counts.map(([name, count]) => `${name} ${count} override(s)`).join(', ')}`;
}

function hasOverlayRows(spec: MasterOverlaySpec): boolean {
  return Object.values(spec.tables).some((rows) => Array.isArray(rows) && rows.length > 0);
}

/**
 * Split the buffered `pending` text plus a new `chunk` into complete lines.
 * The unterminated tail is returned in `pending` so a chunk that ends mid-line
 * never logs half a line; blank lines are dropped.
 */
export function splitCompleteLines(
  pending: string,
  chunk: string,
): { lines: string[]; pending: string } {
  const parts = (pending + chunk).split(/\r?\n/);
  const rest = parts.pop() ?? '';
  return { lines: parts.filter((line) => line !== ''), pending: rest };
}

/** The last unterminated line of a stream that closed without a newline. */
export function flushPendingLine(pending: string): string | undefined {
  const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
  return line === '' ? undefined : line;
}

/**
 * Run the Python builder; resolves with every output line, rejects on a non-zero
 * exit. stdout and stderr are buffered separately, so a line split across two
 * chunks is emitted once, whole, and the remainder is flushed when the child
 * closes.
 */
function runBuilder(log: (line: string) => void): Promise<string[]> {
  return new Promise<string[]>((done, fail) => {
    const lines: string[] = [];
    const stderrLines: string[] = [];
    const pending = { stdout: '', stderr: '' };
    const child = spawn(PYTHON, [resolveMasterOverlayBuilder()], {
      cwd: REPO,
      env: { ...process.env, SUMIRE_DATA_DIR: DATA_DIR },
    });
    const emit = (line: string, isStderr: boolean): void => {
      lines.push(line);
      if (isStderr) stderrLines.push(line);
      log(line);
    };
    const consume = (chunk: Buffer, isStderr: boolean): void => {
      const key = isStderr ? 'stderr' : 'stdout';
      const split = splitCompleteLines(pending[key], chunk.toString());
      pending[key] = split.pending;
      for (const line of split.lines) emit(line, isStderr);
    };
    const flush = (isStderr: boolean): void => {
      const key = isStderr ? 'stderr' : 'stdout';
      const rest = flushPendingLine(pending[key]);
      pending[key] = '';
      if (rest !== undefined) emit(rest, isStderr);
    };
    child.stdout.on('data', (chunk: Buffer) => consume(chunk, false));
    child.stderr.on('data', (chunk: Buffer) => consume(chunk, true));
    child.on('error', (error) => fail(error));
    child.on('close', (code, signal) => {
      flush(false);
      flush(true);
      if (code === 0) {
        done(lines);
        return;
      }
      const tail = stderrLines.slice(-5).join('\n');
      const how = signal ? `signal ${signal}` : `code ${code ?? 'null'}`;
      fail(
        new Error(
          `master overlay builder exited with ${how}${tail === '' ? '' : `:\n${tail}`}`,
        ),
      );
    });
  });
}

/**
 * Write the overlay spec and rebuild the client blobs, then sync the Postgres
 * master to the same rows. Returns how the builder ended: unchanged when the
 * spec hash already matched the index, off when the spec has no rows / the
 * builder removed the overlay, built otherwise.
 *
 * The DB sync runs only after the builder succeeded (an `off` spec still syncs,
 * because it must restore everything the previous sync applied). If it throws,
 * the blobs are already written but the build rejects with the sync error, so
 * the publish path reports it through `clientMasterWarning`.
 */
export async function buildMasterOverlay(
  opts: BuildMasterOverlayOptions = {},
): Promise<{ status: MasterOverlayBuildStatus }> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const spec = await exportMasterOverlaySpec();
  log(summaryLine(spec));
  const lines = await runBuilder(log);

  try {
    const counts = await syncMasterOverridesToDb(spec.finalRows, { log });
    log(dbSyncSummaryLine(counts));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`master overlay: DB sync failed: ${message}`);
    throw error;
  }

  if (!hasOverlayRows(spec)) return { status: 'off' };
  if (lines.some((line) => line.includes('unchanged'))) return { status: 'unchanged' };
  if (lines.some((line) => line.includes('overlay off'))) return { status: 'off' };
  return { status: 'built' };
}

// --- In-process rebuild -----------------------------------------------------

type OverlayBuilder = () => Promise<unknown>;

let builderForTests: OverlayBuilder | undefined;

/** Test hook: replace the real exporter+builder; `undefined` restores it. */
export function setMasterOverlayBuilderForTests(fn: OverlayBuilder | undefined): void {
  builderForTests = fn;
}

async function buildOnce(): Promise<void> {
  if (builderForTests) {
    await builderForTests();
  } else {
    await buildMasterOverlay({
      log: (line) =>
        console.log(line.startsWith('master overlay:') ? line : `master overlay: ${line}`),
    });
  }
  // Also on `unchanged`: the index may have been rewritten with a new hash.
  resetMasterOverlayCache();
}

interface Waiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

let running = false;
let scheduledWaiters: Waiter[] | null = null;

/**
 * Rebuild the overlay off the current published definitions, coalescing bursts.
 * While a build runs, later callers share one queued rerun: a build that starts
 * before they called is not enough, because it may have read the definitions
 * before their write landed. Errors reject the waiters of the failing run.
 */
export function rebuildMasterOverlay(): Promise<void> {
  if (process.env.SUMIRE_MASTER_OVERLAY === '0' || process.env.SUMIRE_RACE_OVERLAY === '0') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (scheduledWaiters === null) scheduledWaiters = [];
    scheduledWaiters.push({ resolve, reject });
    if (!running) void drain();
  });
}

async function drain(): Promise<void> {
  running = true;
  try {
    while (scheduledWaiters !== null) {
      const waiters = scheduledWaiters;
      scheduledWaiters = null;
      try {
        await buildOnce();
        for (const waiter of waiters) waiter.resolve();
      } catch (error) {
        for (const waiter of waiters) waiter.reject(error);
      }
    }
  } finally {
    running = false;
  }
}
