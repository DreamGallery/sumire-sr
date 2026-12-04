// Build the client-side master overlay.
//
// Runs every registered override source, writes
// `phaseA2/out/master_overlay_spec.json`, then hands the patch over to
// `phaseA2/script/build_master_overlay.py`, which copies the master SQLCipher
// partitions and rewrites the affected rows under `phaseA2/blobs_overlay/`.
//
// The work lives in `services/masterUpdater/build.ts` so the admin publish path
// can rebuild in-process; this script is the CLI wrapper for server start.
//
// Usage: node src/scripts/masterOverlay.ts
import { client } from '../db/client.ts';
import { buildMasterOverlay } from '../services/masterUpdater/build.ts';
import '../services/masterUpdater/registerSources.ts';

let code = 1;
try {
  await buildMasterOverlay({ log: (line) => console.log(line) });
  code = 0;
} catch (error) {
  console.error(`master overlay: ${error instanceof Error ? error.message : String(error)}`);
  code = 1;
} finally {
  await client.end().catch(() => {});
}
process.exitCode = code;
