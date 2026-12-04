// Client-side master overlay: serve patched master partitions.
//
// `fastify-api/src/scripts/masterOverlay.ts` collects the override spec and
// `phaseA2/script/build_master_overlay.py` builds `phaseA2/blobs_overlay/<sha>`
// plus `phaseA2/out/master_overlay.json`. This module only advertises and
// serves them; the master updater is the only code that writes the blobs.
//
// See `docs/design/master-updater.md`.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.ts';

export const MASTER_OVERLAY_DIR = path.join(DATA_DIR, 'phaseA2', 'blobs_overlay');
export const MASTER_OVERLAY_INDEX_PATH = path.join(DATA_DIR, 'phaseA2', 'out', 'master_overlay.json');

export interface MasterOverlayPack {
  type: string;
  fileName: string;
  fileSize: number;
}

export interface MasterOverlay {
  specHash: string;
  packs: MasterOverlayPack[];
}

const cache = new Map<string, MasterOverlay | null>();

/** `SUMIRE_MASTER_OVERLAY=0` off; `SUMIRE_RACE_OVERLAY=0` is the old name, still honoured. */
function overlayDisabled(): boolean {
  return process.env.SUMIRE_MASTER_OVERLAY === '0' || process.env.SUMIRE_RACE_OVERLAY === '0';
}

/**
 * Why the pack cannot be served, or null when it is present and the right size.
 * A half-built or hand-edited index must not advertise a partition we cannot
 * serve: the client would delete its cached master and then fail to sync.
 */
function packProblem(dir: string, pack: MasterOverlayPack): string | null {
  const file = path.join(dir, pack.fileName);
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return `${pack.type} blob ${file} is missing`;
  }
  if (size !== pack.fileSize) {
    return `${pack.type} blob ${file} is ${size} bytes, index says ${pack.fileSize}`;
  }
  return null;
}

/**
 * Read the overlay index, cached per process. Missing/disabled file is null.
 * An index whose blobs are missing or the wrong size is also null (overlay
 * off) so a stale index cannot break the client's master sync.
 */
export function loadMasterOverlay(
  options: { indexPath?: string; dir?: string } = {},
): MasterOverlay | null {
  if (overlayDisabled()) return null;
  const indexPath = options.indexPath ?? MASTER_OVERLAY_INDEX_PATH;
  const dir = options.dir ?? MASTER_OVERLAY_DIR;
  const key = `${indexPath}\n${dir}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;

  let overlay: MasterOverlay | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Partial<MasterOverlay>;
    if (typeof parsed.specHash === 'string' && Array.isArray(parsed.packs)) {
      const packs = parsed.packs.filter(
        (pack): pack is MasterOverlayPack =>
          typeof pack?.type === 'string' &&
          typeof pack?.fileName === 'string' &&
          typeof pack?.fileSize === 'number',
      );
      let problem: string | null = null;
      for (const pack of packs) {
        problem = packProblem(dir, pack);
        if (problem !== null) break;
      }
      if (problem !== null) console.warn(`master overlay: ${problem}; overlay off`);
      else overlay = { specHash: parsed.specHash, packs };
    }
  } catch {
    overlay = null;
  }
  cache.set(key, overlay);
  return overlay;
}

/** Test hook: forget cached indexes (including paths injected by tests). */
export function resetMasterOverlayCache(): void {
  cache.clear();
}

/** Version the client has not seen before, so it re-syncs the patched packs. */
export function masterOverlayVersion(base: string, overlay: MasterOverlay): string {
  return createHash('sha256').update(`${base}:master-overlay:${overlay.specHash}`).digest('hex');
}

/** Local blob path for `/master/<type>/<file>`, or null when it is not a pack. */
export function masterOverlayBlobPath(
  type: string,
  file: string,
  options: { dir?: string; overlay?: MasterOverlay | null } = {},
): string | null {
  const overlay = options.overlay !== undefined ? options.overlay : loadMasterOverlay();
  if (!overlay) return null;
  const pack = overlay.packs.find((entry) => entry.type === type && entry.fileName === file);
  if (!pack) return null;
  return path.join(options.dir ?? MASTER_OVERLAY_DIR, pack.fileName);
}
