// Shared types for the client-side master updater.
//
// See `docs/design/master-updater.md`. A source describes client master changes
// with `MasterOverride`s; `spec.ts` merges them and encodes the final rows, and
// `phaseA2/script/build_master_overlay.py` applies them to copies of the
// pristine master partitions.

/** Primary key columns from `phaseA2/out/tables.json` (all but the trailing `data`). */
export type MasterKey = Record<string, string | number>;

/**
 * One source's request to change client master data:
 * - `set` changes named fields of an existing row; the base row comes from
 *   `phaseA2/out/structured/<Table>.json`.
 * - `insert` adds a row the master does not have.
 */
export type MasterOverride =
  | { kind: 'set'; table: string; key: MasterKey; fields: Record<string, unknown> }
  | { kind: 'insert'; table: string; key: MasterKey; row: Record<string, unknown> };

/** A feature that wants client-visible master changes, e.g. the race boards. */
export interface MasterOverrideSource {
  /** Short stable name (`'race'`); the spec's source counts and conflicts use it. */
  name: string;
  /** Overrides from the current published definitions; never reads Postgres master rows. */
  collect(): Promise<MasterOverride[]>;
}
