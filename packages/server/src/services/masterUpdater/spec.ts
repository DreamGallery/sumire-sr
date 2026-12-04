// Collect step of the master updater: run every override source, merge the
// overrides and encode the final client master rows.
//
// The base row for a `set` is the pristine structured master row
// (`phaseA2/out/structured/<Table>.json`), never the Postgres master: the
// updater writes the Postgres master too, so it cannot be its own base. The
// output is `phaseA2/out/master_overlay_spec.json`, which
// `phaseA2/script/build_master_overlay.py` applies to copies of the blobs.
//
// See `docs/design/master-updater.md`.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DATA_DIR } from '../../config.ts';
import '@sumire-sr/protocol/gen/registry.ts';
import { msgRegistry, Writer, encodeMessage, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { listMasterOverrideSources } from './sources.ts';
import type { MasterKey, MasterOverride, MasterOverrideSource } from './types.ts';

const OUT_DIR = join(DATA_DIR, 'phaseA2', 'out');
const TABLES_PATH = join(OUT_DIR, 'tables.json');

/** Where `exportMasterOverlaySpec()` writes the spec the Python builder reads. */
export const MASTER_OVERLAY_SPEC_PATH = join(OUT_DIR, 'master_overlay_spec.json');

export interface MasterOverlaySpecRow {
  key: MasterKey;
  /** base64 of the encoded protobuf row. */
  data: string;
  /** base64 of the pristine master row; `set` rows only, for the encoder-drift check. */
  originalData?: string;
}

export interface MasterOverlaySpec {
  /** sha256 over `tables` only, so the version changes only when the rows do. */
  specHash: string;
  /** Encoded rows per table, ordered by table name then key. */
  tables: Record<string, MasterOverlaySpecRow[]>;
  /** Overrides contributed by each registered source. */
  sources: Record<string, number>;
}

/** One resolved override, kept in memory for the DB sync (never written to the spec file). */
export interface MasterFinalRow {
  table: string;
  key: MasterKey;
  kind: 'set' | 'insert';
  /** The full final row: base row with the `set` fields applied, or the `insert` row. */
  row: Decoded;
}

/** The spec plus its resolved rows; only the spec fields go into the spec file. */
export interface MasterOverlayCollect extends MasterOverlaySpec {
  finalRows: MasterFinalRow[];
}

type TablesMeta = Record<string, { columns?: string[] }>;

interface BaseTable {
  /** Pristine rows keyed by their canonical key. */
  byKey: Map<string, Decoded>;
}

interface CollectState {
  tablesMeta?: TablesMeta;
  structured: Map<string, BaseTable>;
}

interface MergedSet {
  kind: 'set';
  table: string;
  key: MasterKey;
  keyText: string;
  fields: Record<string, unknown>;
  /** Source that named each field, for conflict messages. */
  fieldSources: Record<string, string>;
  /** Every source that touched the row. */
  sources: Set<string>;
}

interface MergedInsert {
  kind: 'insert';
  table: string;
  key: MasterKey;
  keyText: string;
  row: Record<string, unknown>;
  source: string;
}

type Merged = MergedSet | MergedInsert;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadTablesMeta(state: CollectState): Promise<TablesMeta> {
  if (state.tablesMeta !== undefined) return state.tablesMeta;
  let text: string;
  try {
    text = await readFile(TABLES_PATH, 'utf8');
  } catch (error) {
    throw new Error(`master overlay: cannot read ${TABLES_PATH}: ${errorMessage(error)}`);
  }
  state.tablesMeta = JSON.parse(text) as TablesMeta;
  return state.tablesMeta;
}

function keyColumnsOf(meta: TablesMeta, table: string): string[] {
  const columns = meta[table]?.columns;
  if (!Array.isArray(columns) || columns.length < 2) {
    throw new Error(`master overlay: tables.json has no key columns for ${table}`);
  }
  // tables.json lists the key columns then `data`, the encoded row column.
  return columns.slice(0, -1);
}

/**
 * Key text is the row identity: the key columns in `tables.json` order with
 * `String(value)` per column, so `{Number: 6}` and `{Number: '6'}` name the
 * same row. Used for merge grouping, base lookup and the insert-exists check.
 */
function keyTextOf(keyColumns: string[], key: MasterKey): string {
  return keyColumns.map((column) => `${column}=${String(key[column])}`).join('/');
}

function normalizeKey(
  keyColumns: string[],
  key: MasterKey,
  table: string,
  context: string,
): MasterKey {
  const names = Object.keys(key);
  const missing = keyColumns.filter((column) => !names.includes(column));
  const unknown = names.filter((name) => !keyColumns.includes(name));
  if (missing.length > 0 || unknown.length > 0) {
    const problems = [
      missing.length > 0 ? `missing ${missing.join(', ')}` : '',
      unknown.length > 0 ? `unknown ${unknown.join(', ')}` : '',
    ].filter((part) => part !== '');
    throw new Error(
      `master overlay: ${context} key for ${table} must be ${keyColumns.join(', ')} (${problems.join('; ')})`,
    );
  }
  const normalized: MasterKey = {};
  for (const column of keyColumns) normalized[column] = key[column];
  return normalized;
}

async function loadBaseTable(state: CollectState, table: string): Promise<BaseTable> {
  const hit = state.structured.get(table);
  if (hit !== undefined) return hit;
  const path = join(OUT_DIR, 'structured', `${table}.json`);
  const keyColumns = keyColumnsOf(await loadTablesMeta(state), table);
  let rows: Decoded[];
  try {
    rows = JSON.parse(await readFile(path, 'utf8')) as Decoded[];
  } catch (error) {
    throw new Error(`master overlay: cannot read ${path}: ${errorMessage(error)}`);
  }
  const byKey = new Map<string, Decoded>();
  for (const row of rows) {
    if (!keyColumns.every((column) => row[column] !== undefined && row[column] !== null)) continue;
    const key: MasterKey = {};
    for (const column of keyColumns) key[column] = row[column] as string | number;
    byKey.set(keyTextOf(keyColumns, key), row);
  }
  const base = { byKey };
  state.structured.set(table, base);
  return base;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = sortValue(source[key]);
    return sorted;
  }
  return value;
}

function conflictError(
  table: string,
  keyText: string,
  first: string,
  second: string,
  detail: string,
): Error {
  return new Error(
    `master overlay: conflict on ${table} ${keyText} between ${first} and ${second} (${detail})`,
  );
}

function mergeOverride(
  merged: Map<string, Merged>,
  override: MasterOverride,
  key: MasterKey,
  keyColumns: string[],
  source: string,
): void {
  const keyText = keyTextOf(keyColumns, key);
  const id = `${override.table}\n${keyText}`;
  const existing = merged.get(id);

  if (override.kind === 'insert') {
    if (existing === undefined) {
      merged.set(id, {
        kind: 'insert',
        table: override.table,
        key,
        keyText,
        row: { ...override.row },
        source,
      });
      return;
    }
    if (existing.kind === 'insert' && canonicalJson(existing.row) === canonicalJson(override.row)) {
      return;
    }
    if (existing.kind === 'insert') {
      throw conflictError(override.table, keyText, existing.source, source, 'insert rows differ');
    }
    throw conflictError(override.table, keyText, [...existing.sources].join(', '), source, 'set and insert');
  }

  if (existing === undefined) {
    const fields: Record<string, unknown> = {};
    const fieldSources: Record<string, string> = {};
    for (const [field, value] of Object.entries(override.fields)) {
      fields[field] = value;
      fieldSources[field] = source;
    }
    merged.set(id, {
      kind: 'set',
      table: override.table,
      key,
      keyText,
      fields,
      fieldSources,
      sources: new Set([source]),
    });
    return;
  }
  if (existing.kind === 'insert') {
    throw conflictError(override.table, keyText, existing.source, source, 'insert and set');
  }
  existing.sources.add(source);
  for (const [field, value] of Object.entries(override.fields)) {
    if (Object.hasOwn(existing.fields, field)) {
      if (canonicalJson(existing.fields[field]) !== canonicalJson(value)) {
        throw conflictError(
          override.table,
          keyText,
          existing.fieldSources[field],
          source,
          `field ${field}`,
        );
      }
      continue;
    }
    existing.fields[field] = value;
    existing.fieldSources[field] = source;
  }
}

function shapeOf(table: string) {
  const name = `Solis.Common.Proto.Master.${table}`;
  const shape = msgRegistry.get(name);
  if (!shape) throw new Error(`master overlay: protobuf registry has no ${name}`);
  return shape;
}

function encodeRow(table: string, row: Decoded): string {
  const writer = new Writer();
  encodeMessage(shapeOf(table), row, writer);
  return Buffer.from(writer.toBytes()).toString('base64');
}

function rowForSet(merged: MergedSet, base: Decoded | undefined, table: string): Decoded {
  if (base === undefined) {
    throw new Error(
      `master overlay: ${table} ${merged.keyText} has no master row to set (set by ${[...merged.sources].join(', ')})`,
    );
  }
  const fields = new Set(shapeOf(table).fields.map((field) => field.name));
  for (const [field, source] of Object.entries(merged.fieldSources)) {
    if (!fields.has(field)) {
      throw new Error(
        `master overlay: ${table} has no field ${field} (${source} sets ${merged.keyText})`,
      );
    }
  }
  return { ...base, ...merged.fields };
}

function rowForInsert(merged: MergedInsert, base: BaseTable, keyColumns: string[]): Decoded {
  const table = merged.table;
  if (base.byKey.has(merged.keyText)) {
    throw new Error(
      `master overlay: ${table} ${merged.keyText} already has a master row (inserted by ${merged.source})`,
    );
  }
  const row: Decoded = { ...merged.row };
  for (const column of keyColumns) {
    const value = row[column];
    if (value !== undefined && String(value) !== String(merged.key[column])) {
      throw new Error(
        `master overlay: ${table} ${merged.keyText}: insert row has ${column}=${JSON.stringify(value)}, key has ${JSON.stringify(merged.key[column])}`,
      );
    }
    row[column] = merged.key[column];
  }
  return row;
}

/**
 * Run every source (or `sources`, for tests), merge by `(table, key)`, and
 * resolve the merged rows against the pristine structured master data.
 * Deterministic: rows are emitted by table name then key, and the spec hash
 * covers the tables only. `finalRows` carries the same rows in memory for the
 * DB sync; it is not written to the spec file.
 */
export async function collectMasterOverlaySpec(
  sources: readonly MasterOverrideSource[] = listMasterOverrideSources(),
): Promise<MasterOverlayCollect> {
  const state: CollectState = { structured: new Map() };
  const meta = await loadTablesMeta(state);
  const merged = new Map<string, Merged>();
  const counts: Record<string, number> = {};

  for (const source of sources) {
    counts[source.name] = 0;
    const overrides = await source.collect();
    for (const override of overrides) {
      const keyColumns = keyColumnsOf(meta, override.table);
      const key = normalizeKey(keyColumns, override.key, override.table, `${source.name} override`);
      mergeOverride(merged, override, key, keyColumns, source.name);
      counts[source.name] += 1;
    }
  }

  const sorted = [...merged.values()].sort((a, b) =>
    a.table === b.table
      ? a.keyText < b.keyText
        ? -1
        : a.keyText > b.keyText
          ? 1
          : 0
      : a.table < b.table
        ? -1
        : 1,
  );

  const tables: Record<string, MasterOverlaySpecRow[]> = {};
  const finalRows: MasterFinalRow[] = [];
  for (const entry of sorted) {
    const keyColumns = keyColumnsOf(meta, entry.table);
    const base = await loadBaseTable(state, entry.table);
    const row =
      entry.kind === 'set'
        ? rowForSet(entry, base.byKey.get(entry.keyText), entry.table)
        : rowForInsert(entry, base, keyColumns);
    finalRows.push({ table: entry.table, key: entry.key, kind: entry.kind, row });
    const encoded: MasterOverlaySpecRow = {
      key: entry.key,
      data: encodeRow(entry.table, row),
    };
    if (entry.kind === 'set') {
      // The builder checks this against the pristine blob to catch encoder drift.
      encoded.originalData = encodeRow(entry.table, base.byKey.get(entry.keyText)!);
    }
    const rows = (tables[entry.table] ??= []);
    rows.push(encoded);
  }

  const orderedSources: Record<string, number> = {};
  for (const name of Object.keys(counts).sort()) orderedSources[name] = counts[name];
  const specHash = createHash('sha256').update(JSON.stringify(tables)).digest('hex');
  return { specHash, tables, sources: orderedSources, finalRows };
}

/** Collect the spec from the registered sources and write it for the builder. */
export async function exportMasterOverlaySpec(): Promise<MasterOverlayCollect> {
  const collected = await collectMasterOverlaySpec();
  // Only the encoded spec goes to the file and the builder; `finalRows` is the
  // in-memory hand-off to the DB sync.
  const spec: MasterOverlaySpec = {
    specHash: collected.specHash,
    tables: collected.tables,
    sources: collected.sources,
  };
  await mkdir(dirname(MASTER_OVERLAY_SPEC_PATH), { recursive: true });
  await writeFile(MASTER_OVERLAY_SPEC_PATH, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return collected;
}
