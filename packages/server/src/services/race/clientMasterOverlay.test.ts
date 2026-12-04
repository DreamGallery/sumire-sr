// The `race` master override source: ids and row contents the panel overlay
// has always produced, now expressed as `MasterOverride`s. Encoding, merging
// and ordering are `spec.ts`'s job (see `../masterUpdater/spec.test.ts`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '@sumire-sr/protocol/gen/registry.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import type { MasterKey, MasterOverride } from '../masterUpdater/types.ts';
import { collectRaceMasterOverrides, type BuildOverlayInput } from './clientMasterOverlay.ts';

const PANEL_MSG = 'Solis.Common.Proto.Master.RacePanel';
const PANEL_REWARD_MSG = 'Solis.Common.Proto.Master.RacePanelReward';

function panel(areaId: string, number: number, type: number, rewardId: string): Decoded {
  return {
    __msg: PANEL_MSG,
    __unknown: [],
    RaceAreaId: areaId,
    Number: number,
    Type: type,
    RequiredRacePointAmount: 1000,
    RacePanelRewardId: rewardId,
  };
}

function panelReward(id: string, raceId: string, rewardId: string): Decoded {
  return {
    __msg: PANEL_REWARD_MSG,
    __unknown: [],
    Id: id,
    RaceId: raceId,
    RewardId: rewardId,
  };
}

function input(overrides: Partial<BuildOverlayInput> = {}): BuildOverlayInput {
  return {
    races: [{ raceId: 'race-test-0001', panelRewards: { 'race-area-001-01:6': ['rd_auto;item;item-gacha_ticket;1'] } }],
    racePanels: [panel('race-area-001-01', 6, 2, 'race_rd-gold-1-9')],
    racePanelRewards: [],
    resolve: async (refs) => refs.map((ref) => ({ resourceType: 1, resourceId: ref, amount: 1 })),
    rewardExists: async () => true,
    ...overrides,
  };
}

function findOne(
  overrides: readonly MasterOverride[],
  kind: MasterOverride['kind'],
  table: string,
  key: MasterKey,
): MasterOverride {
  const hit = overrides.find(
    (entry) =>
      entry.kind === kind && entry.table === table && JSON.stringify(entry.key) === JSON.stringify(key),
  );
  assert.ok(hit, `override ${kind} ${table} ${JSON.stringify(key)}`);
  return hit;
}

function insertsOf(overrides: readonly MasterOverride[], table: string) {
  return overrides.filter(
    (entry): entry is Extract<MasterOverride, { kind: 'insert' }> =>
      entry.kind === 'insert' && entry.table === table,
  );
}

function setsOf(overrides: readonly MasterOverride[], table: string) {
  return overrides.filter(
    (entry): entry is Extract<MasterOverride, { kind: 'set' }> =>
      entry.kind === 'set' && entry.table === table,
  );
}

test('single inline ref re-points the panel at a synthetic reward row', async () => {
  let resolvedWith: string[] = [];
  const overrides = await collectRaceMasterOverrides(
    input({
      resolve: async (refs) => {
        resolvedWith = refs;
        return [{ resourceType: 1, resourceId: 'item-gacha_ticket', amount: 1 }];
      },
    }),
  );

  assert.deepEqual(resolvedWith, ['rd_auto;item;item-gacha_ticket;1']);
  assert.equal(insertsOf(overrides, 'Reward').length, 0);

  const set = findOne(overrides, 'set', 'RacePanel', { RaceAreaId: 'race-area-001-01', Number: 6 });
  assert.deepEqual(set.kind === 'set' && set.fields, {
    RacePanelRewardId: 'sumire-ovr-race-area-001-01-6',
  });

  const insert = findOne(overrides, 'insert', 'RacePanelReward', {
    Id: 'sumire-ovr-race-area-001-01-6',
    RaceId: 'race-test-0001',
  });
  assert.deepEqual(insert.kind === 'insert' && insert.row, {
    Id: 'sumire-ovr-race-area-001-01-6',
    RaceId: 'race-test-0001',
    RewardId: 'rd_auto;item;item-gacha_ticket;1',
  });
});

test('single Reward-id ref requires the master row and keeps the reference', async () => {
  const seen: string[] = [];
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [{ raceId: 'race-test-0001', panelRewards: { 'race-area-001-01:6': ['rd_backside-21-0831'] } }],
      rewardExists: async (id) => {
        seen.push(id);
        return true;
      },
    }),
  );
  assert.deepEqual(seen, ['rd_backside-21-0831']);
  const [insert] = insertsOf(overrides, 'RacePanelReward');
  assert.deepEqual(insert.row, {
    Id: 'sumire-ovr-race-area-001-01-6',
    RaceId: 'race-test-0001',
    RewardId: 'rd_backside-21-0831',
  });
  assert.equal(insertsOf(overrides, 'Reward').length, 0);
});

test('multiple refs become a synthetic Reward row with resolved resources', async () => {
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [{
        raceId: 'race-test-0001',
        panelRewards: { 'race-area-001-01:6': ['rd_auto;stone;;100', 'rd_backside-21-0831'] },
      }],
      resolve: async () => [
        { resourceType: 2, resourceId: '', amount: 100 },
        { resourceType: 1, resourceId: 'item-medal', amount: 5 },
      ],
    }),
  );

  const rewardId = 'rd-sumire-ovr-race-test-0001-race-area-001-01-6';
  const reward = findOne(overrides, 'insert', 'Reward', { Id: rewardId });
  assert.deepEqual(reward.kind === 'insert' && reward.row, {
    Id: rewardId,
    Resources: [
      { ResourceType: 2, ResourceId: '', Amount: 100 },
      { ResourceType: 1, ResourceId: 'item-medal', Amount: 5 },
    ],
  });

  const [panelRewardRow] = insertsOf(overrides, 'RacePanelReward');
  assert.equal(panelRewardRow.row.RewardId, rewardId);
});

test('two races overriding the same panel share one RacePanel set', async () => {
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [
        { raceId: 'race-b', panelRewards: { 'race-area-001-01:6': ['rd_auto;stone;;10'] } },
        { raceId: 'race-a', panelRewards: { 'race-area-001-01:6': ['rd_auto;stone;;20'] } },
      ],
    }),
  );
  assert.equal(setsOf(overrides, 'RacePanel').length, 1);
  const rows = insertsOf(overrides, 'RacePanelReward');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((entry) => entry.row.RaceId).sort(), ['race-a', 'race-b']);
});

test('races sharing the original reward id keep their master reward', async () => {
  const key = 'race-area-001-01:6';
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [{ raceId: 'race-a', panelRewards: { [key]: ['rd_auto;stone;;10'] } }],
      racePanelRewards: [
        panelReward('race_rd-gold-1-9', 'race-a', 'rd_auto;gold;;100'),
        panelReward('race_rd-gold-1-9', 'race-b', 'rd_auto;gold;;200'),
        panelReward('race_rd-gold-1-9', 'race-c', 'rd_auto;gold;;300'),
        panelReward('race_rd-other-1-9', 'race-b', 'rd_auto;gold;;999'),
      ],
    }),
  );
  const synthetic = 'sumire-ovr-race-area-001-01-6';
  const rows = insertsOf(overrides, 'RacePanelReward');
  assert.deepEqual(
    rows.map((entry) => entry.key),
    [
      { Id: synthetic, RaceId: 'race-a' },
      { Id: synthetic, RaceId: 'race-b' },
      { Id: synthetic, RaceId: 'race-c' },
    ],
  );
  // The overriding race gets the override; the others keep their own reward.
  assert.deepEqual(
    rows.map((entry) => entry.row.RewardId),
    ['rd_auto;stone;;10', 'rd_auto;gold;;200', 'rd_auto;gold;;300'],
  );
});

test('non reward panels throw', async () => {
  await assert.rejects(
    collectRaceMasterOverrides(input({ racePanels: [panel('race-area-001-01', 6, 4, '')] })),
    /race-area-001-01:6.*not a reward panel/,
  );
});

test('unknown panel throws', async () => {
  await assert.rejects(
    collectRaceMasterOverrides(
      input({ racePanels: [panel('race-area-001-01', 7, 2, 'race_rd-gold-1-9')] }),
    ),
    /no RacePanel row for race-area-001-01:6/,
  );
});

test('unknown Reward id throws', async () => {
  await assert.rejects(
    collectRaceMasterOverrides(
      input({
        races: [{ raceId: 'race-test-0001', panelRewards: { 'race-area-001-01:6': ['rd_missing'] } }],
        rewardExists: async () => false,
      }),
    ),
    /rd_missing.*does not exist/,
  );
});

test('empty refs lists are ignored', async () => {
  const overrides = await collectRaceMasterOverrides(
    input({ races: [{ raceId: 'race-test-0001', panelRewards: { 'race-area-001-01:6': [] } }] }),
  );
  assert.deepEqual(overrides, []);
});

test('empty input has no overrides', async () => {
  const overrides = await collectRaceMasterOverrides(input({ races: [], racePanels: [] }));
  assert.deepEqual(overrides, []);
});

test('identical overrides from two races are deduplicated', async () => {
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [
        { raceId: 'race-a', panelRewards: { 'race-area-001-01:6': ['rd_auto;stone;;10'] } },
        { raceId: 'race-b', panelRewards: { 'race-area-001-01:6': ['rd_auto;stone;;10'] } },
      ],
    }),
  );
  assert.equal(setsOf(overrides, 'RacePanel').length, 1);
  assert.equal(insertsOf(overrides, 'RacePanelReward').length, 2);
});

test('a quest song becomes a RaceQuest set row', async () => {
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [
        {
          raceId: 'race-test-0001',
          panelRewards: {},
          questMusic: { 'race-qt-01-0001-panel-001-001': { musicId: 'music-sun-005', chartId: 'chart-sun-005-001' } },
        },
      ],
      racePanels: [],
    }),
  );
  assert.equal(overrides.length, 1);
  const set = findOne(overrides, 'set', 'RaceQuest', { Id: 'race-qt-01-0001-panel-001-001' });
  assert.deepEqual(set.kind === 'set' && set.fields, {
    MusicId: 'music-sun-005',
    MusicChartPatternId: 'chart-sun-005-001',
  });
});

test('two races setting one quest song differently throw', async () => {
  await assert.rejects(
    collectRaceMasterOverrides(
      input({
        races: [
          {
            raceId: 'race-a',
            panelRewards: {},
            questMusic: { 'race-qt-01-0001-panel-001-001': { musicId: 'music-sun-005', chartId: 'chart-sun-005-001' } },
          },
          {
            raceId: 'race-b',
            panelRewards: {},
            questMusic: { 'race-qt-01-0001-panel-001-001': { musicId: 'music-moon-008', chartId: 'chart-moon-008-001' } },
          },
        ],
        racePanels: [],
      }),
    ),
    /race overlay: RaceQuest race-qt-01-0001-panel-001-001 song set differently by races race-a and race-b/,
  );
});

test('identical quest songs from two races are deduplicated', async () => {
  const song = { musicId: 'music-sun-005', chartId: 'chart-sun-005-001' };
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [
        { raceId: 'race-a', panelRewards: {}, questMusic: { 'race-qt-01-0001-panel-001-001': song } },
        { raceId: 'race-b', panelRewards: {}, questMusic: { 'race-qt-01-0001-panel-001-001': song } },
      ],
      racePanels: [],
    }),
  );
  assert.equal(setsOf(overrides, 'RaceQuest').length, 1);
});

test('no quest songs gives no RaceQuest rows', async () => {
  const overrides = await collectRaceMasterOverrides(
    input({
      races: [{ raceId: 'race-a', panelRewards: {} }],
      racePanels: [],
    }),
  );
  assert.equal(setsOf(overrides, 'RaceQuest').length, 0);
});
