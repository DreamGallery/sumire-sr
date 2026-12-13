import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../../config.ts';
import { readStructuredRows, STRUCTURED_DIR } from '../../db/masterTables.ts';
import { isSandbox } from '../../profile.ts';
import { registerMasterOverrideSource } from './sources.ts';
import type { MasterOverride } from './types.ts';

// Older sandbox packs replaced the entry conditions in patch_lock_activity.py.
const entryConditions = new Map([
  [1, 'cd-clear-area-main-007'], // Fan Event
  [3, 'cd-clear-area-main-009'], // Refresh
  [27, 'cd-function_lock-exercise'], // Manager Training
]);

export function activityLockOverrides(rows: readonly Record<string, unknown>[]): MasterOverride[] {
  const overrides: MasterOverride[] = [];
  for (const { Type, UnlockConditionId } of rows) {
    if (typeof Type !== 'number' || UnlockConditionId !== 'cd-sumire-not-implemented') continue;
    const condition = entryConditions.get(Type);
    if (!condition) continue;
    overrides.push({
      kind: 'set', table: 'FunctionLock', key: { Type }, fields: { UnlockConditionId: condition },
    });
  }
  return overrides;
}

if (isSandbox()) {
  registerMasterOverrideSource({
    name: 'activity',
    async collect() {
      // Some packs omit the table keys needed to build an overlay.
      if (!existsSync(join(DATA_DIR, 'phaseA2', 'out', 'tables.json'))) return [];
      if (!existsSync(join(STRUCTURED_DIR, 'FunctionLock.json'))) return [];
      return activityLockOverrides(readStructuredRows('FunctionLock'));
    },
  });
}
