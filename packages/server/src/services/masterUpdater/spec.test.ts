// The collect step: run the sources, merge by (table, key), resolve against
// the pristine structured master data and encode the result.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import '@sumire-sr/protocol/gen/registry.ts';
import { msgRegistry, Reader, decodeMessage, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { DATA_DIR } from '../../config.ts';
import { collectMasterOverlaySpec } from './spec.ts';
import type { MasterOverride, MasterOverrideSource } from './types.ts';

// A real reward panel and a real RacePanelReward row of the structured master.
const PANEL_KEY = { RaceAreaId: 'race-area-001-01', Number: 3 };
const PANEL_REWARD_KEY = { Id: 'race_rd-gold-1-9', RaceId: 'race-22-0228' };

// The suite reads the generated phaseA2 master tables; every collect needs
// tables.json plus the structured rows behind the panel keys. CI runs without
// game data, so the tests skip instead of failing on ENOENT.
const hasMasterData =
  existsSync(join(DATA_DIR, 'phaseA2', 'out', 'tables.json')) &&
  existsSync(join(DATA_DIR, 'phaseA2', 'out', 'structured', 'RacePanel.json')) &&
  existsSync(join(DATA_DIR, 'phaseA2', 'out', 'structured', 'RacePanelReward.json'));
const skip = hasMasterData ? false : 'generated phaseA2 master data unavailable';

function source(name: string, overrides: MasterOverride[]): MasterOverrideSource {
  return { name, collect: async () => overrides };
}

function set(table: string, key: Record<string, string | number>, fields: Record<string, unknown>): MasterOverride {
  return { kind: 'set', table, key, fields };
}

function insert(table: string, key: Record<string, string | number>, row: Record<string, unknown>): MasterOverride {
  return { kind: 'insert', table, key, row };
}

function decode(table: string, data: string): Decoded {
  const shape = msgRegistry.get(`Solis.Common.Proto.Master.${table}`);
  assert.ok(shape, `shape for ${table}`);
  return decodeMessage(shape, new Reader(Buffer.from(data, 'base64')));
}

test('a set keeps the other fields and ships the pristine row as originalData', { skip }, async () => {
  const spec = await collectMasterOverlaySpec([
    source('panel', [set('RacePanel', PANEL_KEY, { RequiredRacePointAmount: 4321 })]),
  ]);

  const rows = spec.tables.RacePanel;
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].key, PANEL_KEY);

  const patched = decode('RacePanel', rows[0].data);
  assert.equal(patched.RequiredRacePointAmount, 4321);
  assert.equal(patched.Type, 2);
  assert.equal(patched.RacePanelRewardId, 'race_rd-item-card_enhance-1-9');

  assert.ok(rows[0].originalData);
  const original = decode('RacePanel', rows[0].originalData!);
  assert.equal(original.RequiredRacePointAmount, 1000);
  assert.equal(original.RacePanelRewardId, 'race_rd-item-card_enhance-1-9');
  assert.deepEqual(spec.sources, { panel: 1 });
});

test('two sources setting different fields of one row merge into one row', { skip }, async () => {
  const spec = await collectMasterOverlaySpec([
    source('points', [set('RacePanel', PANEL_KEY, { RequiredRacePointAmount: 2222 })]),
    source('story', [set('RacePanel', PANEL_KEY, { EventStoryEpisode: 7 })]),
  ]);

  const rows = spec.tables.RacePanel;
  assert.equal(rows.length, 1);
  const patched = decode('RacePanel', rows[0].data);
  assert.equal(patched.RequiredRacePointAmount, 2222);
  assert.equal(patched.EventStoryEpisode, 7);
  assert.deepEqual(spec.sources, { points: 1, story: 1 });
});

test('two sources setting one field to different values conflict', { skip }, async () => {
  await assert.rejects(
    collectMasterOverlaySpec([
      source('first', [set('RacePanel', PANEL_KEY, { RequiredRacePointAmount: 1 })]),
      source('second', [set('RacePanel', PANEL_KEY, { RequiredRacePointAmount: 2 })]),
    ]),
    (error: Error) =>
      /master overlay: conflict on RacePanel .* between first and second \(field RequiredRacePointAmount\)/.test(
        error.message,
      ),
  );
});

test('two identical sets merge silently', { skip }, async () => {
  const override = set('RacePanel', PANEL_KEY, { RequiredRacePointAmount: 5 });
  const spec = await collectMasterOverlaySpec([source('a', [override]), source('b', [override])]);
  assert.equal(spec.tables.RacePanel.length, 1);
  assert.deepEqual(spec.sources, { a: 1, b: 1 });
});

test('inserting a key that already exists throws', { skip }, async () => {
  await assert.rejects(
    collectMasterOverlaySpec([
      source('inserter', [
        insert('RacePanelReward', PANEL_REWARD_KEY, { RewardId: 'rd_auto;gold;;1' }),
      ]),
    ]),
    /RacePanelReward .*already has a master row \(inserted by inserter\)/,
  );
});

test('an insert whose key differs only in number/string type still matches the master row', { skip }, async () => {
  await assert.rejects(
    collectMasterOverlaySpec([
      source('inserter', [
        // The master row has Number: 6 as a number; the insert names it as a string.
        insert('RacePanel', { RaceAreaId: 'race-area-001-01', Number: '6' }, { Type: 2 }),
      ]),
    ]),
    /RacePanel .*already has a master row \(inserted by inserter\)/,
  );
});

test('two inserts on one key with different rows conflict, naming both sources', { skip }, async () => {
  await assert.rejects(
    collectMasterOverlaySpec([
      source('first', [
        insert('RacePanelReward', { Id: 'sumire-test', RaceId: 'race-x' }, { RewardId: 'rd_auto;gold;;1' }),
      ]),
      source('second', [
        insert('RacePanelReward', { Id: 'sumire-test', RaceId: 'race-x' }, { RewardId: 'rd_auto;gold;;2' }),
      ]),
    ]),
    /conflict on RacePanelReward .* between first and second \(insert rows differ\)/,
  );
});

test('originalData decodes to the untouched master row', { skip }, async () => {
  const spec = await collectMasterOverlaySpec([
    source('panel', [
      set('RacePanel', { RaceAreaId: 'race-area-001-01', Number: 6 }, { RacePanelRewardId: 'rd_auto;gold;;1' }),
    ]),
  ]);
  const [row] = spec.tables.RacePanel;
  assert.ok(row.originalData);
  const original = decode('RacePanel', row.originalData);
  assert.equal(original.RacePanelRewardId, 'race_rd-gold-1-9');
  assert.equal(original.RaceQuestId, undefined);
});

test('setting a row that does not exist throws', { skip }, async () => {
  await assert.rejects(
    collectMasterOverlaySpec([
      source('setter', [
        set('RacePanel', { RaceAreaId: 'race-area-999-99', Number: 1 }, { Type: 2 }),
      ]),
    ]),
    /has no master row to set \(set by setter\)/,
  );
});

test('setting an unknown field throws', { skip }, async () => {
  await assert.rejects(
    collectMasterOverlaySpec([source('setter', [set('RacePanel', PANEL_KEY, { Nope: 1 })])]),
    /master overlay: RacePanel has no field Nope \(setter sets .*\)/,
  );
});

test('a set and an insert on one key conflict', { skip }, async () => {
  await assert.rejects(
    collectMasterOverlaySpec([
      source('setter', [set('RacePanelReward', PANEL_REWARD_KEY, { RewardId: 'rd_auto;gold;;1' })]),
      source('inserter', [insert('RacePanelReward', PANEL_REWARD_KEY, { RewardId: 'rd_auto;gold;;2' })]),
    ]),
    /conflict on RacePanelReward .* between setter and inserter \(set and insert\)/,
  );
});

test('an insert gets its key columns filled in and no originalData', { skip }, async () => {
  const spec = await collectMasterOverlaySpec([
    source('inserter', [insert('RacePanelReward', { Id: 'sumire-test', RaceId: 'race-x' }, { RewardId: 'rd_auto;gold;;1' })]),
  ]);
  const [row] = spec.tables.RacePanelReward;
  assert.equal(row.originalData, undefined);
  const decoded = decode('RacePanelReward', row.data);
  assert.equal(decoded.Id, 'sumire-test');
  assert.equal(decoded.RaceId, 'race-x');
  assert.equal(decoded.RewardId, 'rd_auto;gold;;1');
});

test('the output order and hash do not depend on source or row order', { skip }, async () => {
  const points = source('points', [set('RacePanel', PANEL_KEY, { RequiredRacePointAmount: 7 })]);
  const reward = source('reward', [
    insert('RacePanelReward', { Id: 'sumire-test', RaceId: 'race-x' }, { RewardId: 'rd_auto;gold;;1' }),
  ]);

  const forward = await collectMasterOverlaySpec([points, reward]);
  const backward = await collectMasterOverlaySpec([reward, points]);
  assert.equal(forward.specHash, backward.specHash);
  assert.deepEqual(forward.tables, backward.tables);

  // tables sorted by name, rows sorted by key text
  assert.deepEqual(Object.keys(forward.tables), Object.keys(forward.tables).slice().sort());
  for (const rows of Object.values(forward.tables)) {
    const keys = rows.map((row) => JSON.stringify(row.key));
    assert.deepEqual(keys, keys.slice().sort());
  }
});

test('a source with no overrides is still counted', { skip }, async () => {
  const spec = await collectMasterOverlaySpec([source('idle', [])]);
  assert.deepEqual(spec.tables, {});
  assert.deepEqual(spec.sources, { idle: 0 });
});
