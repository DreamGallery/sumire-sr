// The overlay CLI and the running server share the same sources.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSandbox } from '../../profile.ts';
import './registerSources.ts';
import { listMasterOverrideSources } from './sources.ts';

test('registerSources includes race and the sandbox-only activity locks', () => {
  const names = listMasterOverrideSources().map((source) => source.name);
  assert.ok(names.includes('race'), `registered sources: ${names.join(', ')}`);
  assert.equal(names.includes('activity'), isSandbox());
});

test('restore only the three supported sandbox locks and preserve custom conditions', async () => {
  const { activityLockOverrides } = await import('./activityLocks.ts');
  const locked = [1, 2, 3, 27, 36].map(Type => ({ Type, UnlockConditionId: 'cd-sumire-not-implemented' }));
  assert.deepEqual(activityLockOverrides(locked), [
    { kind: 'set', table: 'FunctionLock', key: { Type: 1 }, fields: { UnlockConditionId: 'cd-clear-area-main-007' } },
    { kind: 'set', table: 'FunctionLock', key: { Type: 3 }, fields: { UnlockConditionId: 'cd-clear-area-main-009' } },
    { kind: 'set', table: 'FunctionLock', key: { Type: 27 }, fields: { UnlockConditionId: 'cd-function_lock-exercise' } },
  ]);
  assert.deepEqual(activityLockOverrides([
    { Type: 1, UnlockConditionId: 'custom' },
    { Type: 3, UnlockConditionId: 'cd-clear-area-main-009' },
    { Type: 27 },
  ]), []);
});
