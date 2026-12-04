// Seed the curated A2 master-data tables into Postgres from
// phaseA2/out/structured/<Type>.json. Re-runnable: each table is cleared then
// fully re-inserted, and the manifest version is recorded in server_meta.
//
// Usage: npm run db:seed-master
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableColumns, sql } from 'drizzle-orm';
import { db } from './client.ts';
import { serverMeta } from './schema.ts';
import {
  MASTER_TABLES,
  STRUCTURED_DIR,
  readStructuredRows,
  toDbRow,
  type MasterType,
} from './masterTables.ts';

const MANIFEST_PATH = join(STRUCTURED_DIR, '..', 'manifest.json');

// Keep each INSERT under postgres-js' ~65535 bind-parameter ceiling.
const MAX_PARAMS = 30000;

async function seedTable(type: MasterType): Promise<number> {
  const table = MASTER_TABLES[type];
  const colNames = Object.keys(getTableColumns(table));
  const rows = readStructuredRows(type);

  await db.execute(sql`delete from ${table}`);
  if (rows.length === 0) return 0;

  const values = rows.map((r) => toDbRow(table, r));

  const perChunk = Math.max(1, Math.floor(MAX_PARAMS / colNames.length));
  let inserted = 0;
  for (let i = 0; i < values.length; i += perChunk) {
    const chunk = values.slice(i, i + perChunk);
    await db.insert(table).values(chunk);
    inserted += chunk.length;
  }
  return inserted;
}

async function main() {
  const version = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')).version as string;
  let grand = 0;
  for (const type of Object.keys(MASTER_TABLES) as MasterType[]) {
    const n = await seedTable(type);
    grand += n;
    console.log(`  ${type.padEnd(18)} ${n} rows`);
  }
  await db
    .insert(serverMeta)
    .values({ key: 'master_version', value: version })
    .onConflictDoUpdate({
      target: serverMeta.key,
      set: { value: version, updatedAt: new Date() },
    });
  console.log(`seeded ${grand} master rows; version=${version}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
