// DB sync step of the master updater: write the final overridden master rows to
// Postgres so the server reads the same rows as the client blobs.
//
// For every row the client overlay carries the Postgres row is replaced
// (delete by key, insert the final row). Rows the previous sync applied but the
// new one no longer does are reverted: a `set` is restored from the pristine
// structured master, an `insert` is deleted. `master_override_applied` records
// what was applied so the next sync knows what to revert; the whole sync runs in
// one transaction so a failure leaves the DB as it was.
//
// Tables that only the client master carries (not in `MASTER_TABLES`) are
// skipped and logged once per process.
//
// See `docs/design/master-updater.md` (pipeline step 3).
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import {
  MASTER_TABLES,
  readStructuredRows,
  toDbRow,
  type MasterTable,
  type MasterType,
} from '../../db/masterTables.ts';
import { masterOverrideApplied } from '../../db/schema.ts';
import type { MasterFinalRow } from './spec.ts';
import type { MasterKey } from './types.ts';

export interface DbSyncOptions {
  /** Receives the per-table client-only notes and any warnings. */
  log?: (line: string) => void;
  /** Test hook: runs after the overridden rows are written, inside the transaction. */
  afterUpsert?: () => void;
}

export interface DbSyncCounts {
  /** Overridden rows written (deleted then re-inserted) to the Postgres master. */
  upserted: number;
  /** Previously overridden `set` rows put back to their pristine value. */
  restored: number;
  /** Previously overridden `insert` rows removed. */
  deleted: number;
  /** Client-only tables the spec touched; not synced to Postgres. */
  skippedTables: string[];
}

/** Client-only tables already reported, so each is logged once per process. */
const reportedClientOnly = new Set<string>();

function isMasterTable(table: string): table is MasterType {
  return Object.hasOwn(MASTER_TABLES, table);
}

/** The key with its columns sorted, so the same key always serializes the same. */
function keyJsonOf(key: MasterKey): string {
  const sorted: MasterKey = {};
  for (const column of Object.keys(key).sort()) sorted[column] = key[column];
  return JSON.stringify(sorted);
}

function appliedId(table: string, keyJson: string): string {
  return `${table}\n${keyJson}`;
}

/**
 * `where` clause matching the row named by `key`: every key column equal, with
 * the value mapped the same way the inserted row maps it (bool 0/1 included).
 */
function keyWhere(table: MasterTable, key: MasterKey): SQL {
  const mapped = toDbRow(table, key as Record<string, unknown>);
  const parts = Object.keys(key).map((column) => {
    const value = mapped[column];
    if (value === undefined) {
      throw new Error(`master overlay: ${column} is not a column of the master table for this key`);
    }
    return sql`${sql.identifier(column)} = ${value}`;
  });
  if (parts.length === 0) throw new Error('master overlay: cannot sync a row with an empty key');
  return sql.join(parts, sql` and `);
}

/** The pristine structured row named by `key`, matched type-insensitively. */
function findPristineRow(
  type: MasterType,
  key: MasterKey,
  rows: Record<string, unknown>[],
): Record<string, unknown> | undefined {
  const columns = Object.keys(key);
  return rows.find((row) => columns.every((column) => String(row[column]) === String(key[column])));
}

/**
 * Apply the final master rows to Postgres and revert the ones this sync no
 * longer overrides. One transaction: either all rows and the applied table move
 * together, or nothing changes.
 */
export async function syncMasterOverridesToDb(
  finalRows: readonly MasterFinalRow[],
  options: DbSyncOptions = {},
): Promise<DbSyncCounts> {
  const log = options.log ?? ((line: string) => console.log(line));

  // Client-only tables never reach Postgres; report them once per process.
  const skipped = new Set<string>();
  for (const row of finalRows) {
    if (isMasterTable(row.table)) continue;
    skipped.add(row.table);
    if (!reportedClientOnly.has(row.table)) {
      reportedClientOnly.add(row.table);
      log(`master overlay: ${row.table} is client-only, not synced to Postgres`);
    }
  }

  const synced = finalRows.filter(
    (row): row is MasterFinalRow & { table: MasterType } => isMasterTable(row.table),
  );
  const newIds = new Set(synced.map((row) => appliedId(row.table, keyJsonOf(row.key))));
  const pristine = new Map<MasterType, Record<string, unknown>[]>();

  const counts: DbSyncCounts = {
    upserted: 0,
    restored: 0,
    deleted: 0,
    skippedTables: [...skipped].sort(),
  };

  await db.transaction(async (tx) => {
    // a. What the previous sync applied.
    const previous = await tx.select().from(masterOverrideApplied);

    // b. Write every overridden row: delete by key, insert the final row.
    for (const row of synced) {
      const table = MASTER_TABLES[row.table];
      await tx.execute(sql`delete from ${table} where ${keyWhere(table, row.key)}`);
      await tx.insert(table).values(toDbRow(table, row.row));
      counts.upserted += 1;
    }
    options.afterUpsert?.();

    // c. Revert the rows this sync no longer overrides.
    for (const applied of previous) {
      if (!isMasterTable(applied.tableName)) continue;
      if (newIds.has(appliedId(applied.tableName, applied.keyJson))) continue;
      const type = applied.tableName;
      const table = MASTER_TABLES[type];
      const key = JSON.parse(applied.keyJson) as MasterKey;
      if (applied.kind === 'insert') {
        await tx.execute(sql`delete from ${table} where ${keyWhere(table, key)}`);
        counts.deleted += 1;
        continue;
      }
      let rows = pristine.get(type);
      if (rows === undefined) {
        rows = readStructuredRows(type);
        pristine.set(type, rows);
      }
      const row = findPristineRow(type, key, rows);
      if (row === undefined) {
        throw new Error(
          `master overlay: cannot restore ${type} ${applied.keyJson} (no pristine structured row)`,
        );
      }
      await tx.execute(sql`delete from ${table} where ${keyWhere(table, key)}`);
      await tx.insert(table).values(toDbRow(table, row));
      counts.restored += 1;
    }

    // d. Record what this sync applied, replacing the previous set.
    await tx.delete(masterOverrideApplied);
    if (synced.length > 0) {
      await tx
        .insert(masterOverrideApplied)
        .values(
          synced.map((row) => ({
            tableName: row.table,
            keyJson: keyJsonOf(row.key),
            kind: row.kind,
          })),
        );
    }
  });

  return counts;
}

/** `master overlay: DB sync: 2 upserted, 1 restored, 0 deleted` for the build log. */
export function dbSyncSummaryLine(counts: DbSyncCounts): string {
  const skipped =
    counts.skippedTables.length > 0 ? `, ${counts.skippedTables.length} client-only` : '';
  return `master overlay: DB sync: ${counts.upserted} upserted, ${counts.restored} restored, ${counts.deleted} deleted${skipped}`;
}
