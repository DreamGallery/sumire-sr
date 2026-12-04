// `registerSources.ts` exists so the overlay CLI sees the same sources as the
// running server: importing it must register the race source.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import './registerSources.ts';
import { listMasterOverrideSources } from './sources.ts';

test('importing registerSources registers the race source', () => {
  const names = listMasterOverrideSources().map((source) => source.name);
  assert.ok(names.includes('race'), `registered sources: ${names.join(', ')}`);
});
