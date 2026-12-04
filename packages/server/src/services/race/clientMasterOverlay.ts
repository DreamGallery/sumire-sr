// Client-side master overrides for race board rewards.
//
// A published race draft can override the reward of individual board panels
// (`panelRewards`). The server already grants the override in `Race:MovePanel`,
// but the client draws the board from its own copies of `RacePanel` /
// `RacePanelReward` / `Reward`, so it would still show the master reward unless
// we serve patched master partitions.
//
// This module is the `race` source of the master updater: it turns the drafts
// into `MasterOverride`s (`set RacePanel.RacePanelRewardId`, `insert
// RacePanelReward`, `insert Reward`). It is pure apart from the injected
// `resolve` / `rewardExists` callbacks (and the DB-backed loaders at the
// bottom), so the id rules can be unit-tested without a database.
//
// See `docs/design/master-updater.md` and `docs/RACE.md`.
import { readFile } from 'node:fs/promises';
import { and, eq, isNotNull } from 'drizzle-orm';
import { DATA_DIR } from '../../config.ts';
import { db } from '../../db/client.ts';
import { eventDefinitions } from '../../db/schema.ts';
import { getReward } from '../../master/index.ts';
import type { Grant } from '../../master/reward.ts';
import { resolveRewardRefs } from '../../master/reward.ts';
import '@sumire-sr/protocol/gen/registry.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import type { MasterOverride } from '../masterUpdater/types.ts';
import { racePlugin } from './plugin.ts';
import type { RaceQuestMusic } from './types.ts';

export interface OverlayRace {
  raceId: string;
  panelRewards: Record<string, readonly string[]>;
  /** VENUS quest song overrides, keyed by race quest id. */
  questMusic?: Record<string, RaceQuestMusic>;
}

export interface BuildOverlayInput {
  races: OverlayRace[];
  /** Structured `Solis.Common.Proto.Master.RacePanel` rows from master data. */
  racePanels: readonly Decoded[];
  /**
   * Structured `Solis.Common.Proto.Master.RacePanelReward` rows from master
   * data. Races that do not override a re-pointed panel keep their master row,
   * re-keyed to the synthetic id (see `collectRaceMasterOverrides`).
   */
  racePanelRewards: readonly Decoded[];
  /** Resolves reward references to the grants `Race:MovePanel` applies. */
  resolve: (refs: string[]) => Promise<Grant[]>;
  rewardExists: (id: string) => Promise<boolean>;
}

const PANEL_MSG = 'Solis.Common.Proto.Master.RacePanel';
const PANEL_REWARD_MSG = 'Solis.Common.Proto.Master.RacePanelReward';
const PANEL_REWARD = 2;
const INLINE_PREFIX = 'rd_auto;';

/** `"<areaId>:<panelNumber>"`; area ids may contain `-`, never `:`. */
function parsePanelKey(key: string): { areaId: string; panelNumber: number } {
  const split = key.lastIndexOf(':');
  const areaId = split < 0 ? '' : key.slice(0, split);
  const rawNumber = split < 0 ? '' : key.slice(split + 1);
  if (areaId === '' || !/^[1-9]\d*$/.test(rawNumber)) {
    throw new Error(`race overlay: bad panel key ${key}`);
  }
  return { areaId, panelNumber: Number(rawNumber) };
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

/** One override per `(kind, table, key)`; identical repeats merge, others conflict. */
function putOverride(
  overrides: Map<string, MasterOverride>,
  override: MasterOverride,
  context: string,
): void {
  const id = `${override.kind}\n${override.table}\n${JSON.stringify(override.key)}`;
  const existing = overrides.get(id);
  if (existing !== undefined) {
    const same =
      existing.kind === 'set' && override.kind === 'set'
        ? canonicalJson(existing.fields) === canonicalJson(override.fields)
        : existing.kind === 'insert' && override.kind === 'insert'
          ? canonicalJson(existing.row) === canonicalJson(override.row)
          : false;
    if (!same) throw new Error(`race overlay: conflicting ${context} rows for ${JSON.stringify(override.key)}`);
    return;
  }
  overrides.set(id, override);
}

/**
 * Turn published race panel overrides into master overrides. Ids and row
 * contents are the ones the overlay has always produced:
 * - the panel is re-pointed at `sumire-ovr-<area>-<panel>`;
 * - a `RacePanelReward` row carries the override for each overriding race;
 * - other races sharing the panel keep their master reward, re-keyed;
 * - multi-ref overrides add a synthetic `Reward` row;
 * - each VENUS quest song override sets `RaceQuest.MusicId` /
 *   `MusicChartPatternId`.
 */
export async function collectRaceMasterOverrides(
  input: BuildOverlayInput,
): Promise<MasterOverride[]> {
  const panelByKey = new Map<string, Decoded>();
  for (const row of input.racePanels) {
    if (row.__msg !== undefined && row.__msg !== PANEL_MSG) continue;
    panelByKey.set(`${String(row.RaceAreaId ?? '')}:${Number(row.Number ?? 0)}`, row);
  }

  // Master `RacePanelReward` rows still on their original id, keyed by it. The
  // re-pointed `RacePanel` is drawn for every race that shares the panel, so a
  // race that does not override this panel needs its master row re-keyed to the
  // synthetic id or its board would come up with no reward at all.
  const pristineRewards = new Map<string, { raceId: string; rewardId: string }[]>();
  for (const row of input.racePanelRewards) {
    if (row.__msg !== undefined && row.__msg !== PANEL_REWARD_MSG) continue;
    const id = typeof row.Id === 'string' ? row.Id : null;
    const raceId = typeof row.RaceId === 'string' ? row.RaceId : null;
    const rewardId = typeof row.RewardId === 'string' ? row.RewardId : null;
    if (id === null || raceId === null || rewardId === null) continue;
    const list = pristineRewards.get(id) ?? [];
    list.push({ raceId, rewardId });
    pristineRewards.set(id, list);
  }

  // Races that override each panel key; fallback rows must skip them so the
  // override below wins.
  const overridersByKey = new Map<string, Set<string>>();
  for (const race of input.races) {
    for (const [key, refs] of Object.entries(race.panelRewards)) {
      if (refs.length === 0) continue;
      const set = overridersByKey.get(key) ?? new Set<string>();
      set.add(race.raceId);
      overridersByKey.set(key, set);
    }
  }

  const overrides = new Map<string, MasterOverride>();
  const fallbacksDone = new Set<string>();

  for (const race of input.races) {
    for (const [key, refs] of Object.entries(race.panelRewards)) {
      if (refs.length === 0) continue;
      const { areaId, panelNumber } = parsePanelKey(key);
      const panel = panelByKey.get(`${areaId}:${panelNumber}`);
      if (panel === undefined) {
        throw new Error(`race overlay: no RacePanel row for ${key}`);
      }
      if (Number(panel.Type) !== PANEL_REWARD) {
        throw new Error(`race overlay: panel ${key} is not a reward panel (type ${String(panel.Type)})`);
      }

      // Reward ids are shared between panels, so the overridden panel gets its
      // own `RacePanelReward` row. The id deliberately excludes the race id:
      // `RacePanelReward` is keyed by `(Id, RaceId)`, so two races may override
      // the same panel while sharing one re-pointed `RacePanel` row.
      const panelRewardId = `sumire-ovr-${areaId}-${panelNumber}`;
      let rewardId = refs[0];

      if (refs.length === 1) {
        const ref = refs[0];
        if (ref.startsWith(INLINE_PREFIX)) {
          const grants = await input.resolve([ref]);
          if (grants.length === 0) {
            throw new Error(`race overlay: inline ref ${ref} for ${key} resolves to no grants`);
          }
        } else if (!(await input.rewardExists(ref))) {
          throw new Error(`race overlay: reward ${ref} for ${key} does not exist`);
        }
      } else {
        rewardId = `rd-sumire-ovr-${race.raceId}-${areaId}-${panelNumber}`;
        const grants = await input.resolve([...refs]);
        if (grants.length === 0) {
          throw new Error(`race overlay: refs for ${key} resolve to no grants`);
        }
        putOverride(
          overrides,
          {
            kind: 'insert',
            table: 'Reward',
            key: { Id: rewardId },
            row: {
              Id: rewardId,
              Resources: grants.map((grant) => ({
                ResourceType: grant.resourceType,
                ResourceId: grant.resourceId,
                Amount: grant.amount,
              })),
            },
          },
          'Reward',
        );
      }

      putOverride(
        overrides,
        {
          kind: 'set',
          table: 'RacePanel',
          key: { RaceAreaId: areaId, Number: panelNumber },
          fields: { RacePanelRewardId: panelRewardId },
        },
        'RacePanel',
      );
      putOverride(
        overrides,
        {
          kind: 'insert',
          table: 'RacePanelReward',
          key: { Id: panelRewardId, RaceId: race.raceId },
          row: { Id: panelRewardId, RaceId: race.raceId, RewardId: rewardId },
        },
        'RacePanelReward',
      );

      // Every other race that shares the original reward id keeps its master
      // reward, re-keyed to the synthetic id the patched panel points at.
      const originalRewardId = panel.RacePanelRewardId;
      if (
        typeof originalRewardId === 'string' &&
        originalRewardId !== '' &&
        !fallbacksDone.has(panelRewardId)
      ) {
        fallbacksDone.add(panelRewardId);
        const overriders = overridersByKey.get(key) ?? new Set([race.raceId]);
        for (const pristine of pristineRewards.get(originalRewardId) ?? []) {
          if (overriders.has(pristine.raceId)) continue;
          putOverride(
            overrides,
            {
              kind: 'insert',
              table: 'RacePanelReward',
              key: { Id: panelRewardId, RaceId: pristine.raceId },
              row: { Id: panelRewardId, RaceId: pristine.raceId, RewardId: pristine.rewardId },
            },
            'RacePanelReward',
          );
        }
      }
    }
  }

  // VENUS quest songs: the client draws the song from its master `RaceQuest`
  // row, so an override is a `set` of the two song columns. A quest belongs to
  // one race, but a shared board area can publish it twice; equal values
  // collapse, different values are a draft conflict.
  const questSongs = new Map<string, { musicId: string; chartId: string; raceId: string }>();
  for (const race of input.races) {
    for (const [questId, song] of Object.entries(race.questMusic ?? {})) {
      const existing = questSongs.get(questId);
      if (existing === undefined) {
        questSongs.set(questId, {
          musicId: song.musicId,
          chartId: song.chartId,
          raceId: race.raceId,
        });
      } else if (existing.musicId !== song.musicId || existing.chartId !== song.chartId) {
        throw new Error(
          `race overlay: RaceQuest ${questId} song set differently by races ${existing.raceId} and ${race.raceId}`,
        );
      }
    }
  }
  for (const [questId, song] of questSongs) {
    putOverride(
      overrides,
      {
        kind: 'set',
        table: 'RaceQuest',
        key: { Id: questId },
        fields: { MusicId: song.musicId, MusicChartPatternId: song.chartId },
      },
      'RaceQuest',
    );
  }

  return [...overrides.values()];
}

/** Published race drafts with their panel reward overrides, sorted by race id. */
export async function loadPublishedRaceOverrides(): Promise<OverlayRace[]> {
  const rows = await db
    .select({ id: eventDefinitions.id, published: eventDefinitions.published })
    .from(eventDefinitions)
    .where(and(eq(eventDefinitions.kind, 'race'), isNotNull(eventDefinitions.published)));

  const races: OverlayRace[] = rows.map((row) => {
    const draft = racePlugin.parseDraft(row.published);
    const overrides: Record<string, readonly string[]> = {};
    for (const [key, refs] of Object.entries(draft.panelRewards ?? {})) {
      if (refs.length > 0) overrides[key] = [...refs];
    }
    const questMusic: Record<string, RaceQuestMusic> = {};
    for (const [questId, song] of Object.entries(draft.questMusic ?? {})) {
      questMusic[questId] = { musicId: song.musicId, chartId: song.chartId };
    }
    return { raceId: draft.raceId || row.id, panelRewards: overrides, questMusic };
  });
  races.sort((a, b) => (a.raceId < b.raceId ? -1 : a.raceId > b.raceId ? 1 : 0));
  return races;
}

async function readStructured(table: 'RacePanel' | 'RacePanelReward'): Promise<Decoded[]> {
  return JSON.parse(
    await readFile(`${DATA_DIR}/phaseA2/out/structured/${table}.json`, 'utf8'),
  ) as Decoded[];
}

/** The race source's `collect()`: published drafts applied to the master data. */
export async function collectRaceOverrides(): Promise<MasterOverride[]> {
  const [racePanels, racePanelRewards] = await Promise.all([
    readStructured('RacePanel'),
    readStructured('RacePanelReward'),
  ]);
  const races = await loadPublishedRaceOverrides();
  return collectRaceMasterOverrides({
    races,
    racePanels,
    racePanelRewards,
    resolve: resolveRewardRefs,
    rewardExists: async (id) => (await getReward(id)) !== null,
  });
}
