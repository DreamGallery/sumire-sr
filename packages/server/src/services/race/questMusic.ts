// Master-data lookups for the VENUS quest song override (`draft.questMusic`).
//
// The override names a `Music` row and one of its `MusicChartPattern` rows. The
// master `MusicChartPattern` table is stored one row per note, so the chart ids
// are deduplicated here; there is no music column on the row, so a chart
// belongs to a song by id shape: `chart-<suffix>-<pattern>` for
// `music-<suffix>`.
//
// Both the race plugin's validation and the admin song picker read the pristine
// structured JSON (`phaseA2/out/structured/<Table>.json`), which the master
// updater never rewrites. The parsed rows are cached in memory: master data is
// replaced wholesale by a redeploy, not edited in place.
//
// See `docs/design/master-updater.md` and `docs/RACE.md`.
import { readFileSync } from 'node:fs';
import { DATA_DIR } from '../../config.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { venusQuestIdsOfPanels, type RaceBoardPanelSource } from './boardPreview.ts';

const MUSIC_TABLE = 'Music';
const CHART_TABLE = 'MusicChartPattern';
const PANEL_TABLE = 'RacePanel';
const MUSIC_PREFIX = 'music-';
const CHART_PREFIX = 'chart-';

/** One song the admin can pick: at least one chart pattern. */
export interface SongCharts {
  musicId: string;
  /** `Music.Name`. */
  name: string;
  /** Distinct `MusicChartPattern.Id` values of the song, sorted. */
  charts: string[];
}

export interface SongCatalog {
  /** Songs with at least one chart, sorted by `musicId`. */
  songs: readonly SongCharts[];
  /** Every `Music.Id`. */
  musicIds: ReadonlySet<string>;
  /** Every distinct `MusicChartPattern.Id`. */
  chartIds: ReadonlySet<string>;
}

/** `chart-<suffix>-` for `music-<suffix>`; `''` for anything else. */
export function chartIdPrefixFor(musicId: string): string {
  if (!musicId.startsWith(MUSIC_PREFIX)) return '';
  return `${CHART_PREFIX}${musicId.slice(MUSIC_PREFIX.length)}-`;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readStructured<T>(table: string): T[] {
  return JSON.parse(readFileSync(`${DATA_DIR}/phaseA2/out/structured/${table}.json`, 'utf8')) as T[];
}

let catalogCache: SongCatalog | null | undefined;
let panelsCache: Decoded[] | null | undefined;

/** Structured `RacePanel` rows, or `null` when the master data is unavailable. */
function racePanels(): Decoded[] | null {
  if (panelsCache !== undefined) return panelsCache;
  try {
    panelsCache = readStructured<Decoded>(PANEL_TABLE);
  } catch {
    panelsCache = null;
  }
  return panelsCache;
}

/** Builds the song catalog once; `null` when the structured JSON is missing. */
export function songCatalog(): SongCatalog | null {
  if (catalogCache !== undefined) return catalogCache;
  try {
    const music = readStructured<Decoded>(MUSIC_TABLE);
    const charts = readStructured<Decoded>(CHART_TABLE);
    const musicIds = new Set<string>();
    const chartIds = new Set<string>();
    for (const row of music) {
      const id = text(row.Id);
      if (id !== '') musicIds.add(id);
    }
    for (const row of charts) {
      const id = text(row.Id);
      if (id !== '') chartIds.add(id);
    }
    const songs: SongCharts[] = [];
    for (const row of music) {
      const musicId = text(row.Id);
      if (musicId === '') continue;
      const prefix = chartIdPrefixFor(musicId);
      if (prefix === '') continue;
      const songCharts = [...chartIds].filter((id) => id.startsWith(prefix)).sort();
      if (songCharts.length === 0) continue;
      songs.push({ musicId, name: text(row.Name), charts: songCharts });
    }
    songs.sort((a, b) => (a.musicId < b.musicId ? -1 : a.musicId > b.musicId ? 1 : 0));
    catalogCache = { songs, musicIds, chartIds };
  } catch {
    catalogCache = null;
  }
  return catalogCache;
}

/**
 * The VENUS (type 3) `RaceQuestId`s of the race's board areas, computed from
 * the structured `RacePanel` rows with the same rule the admin board preview
 * uses. `null` when the master data is unavailable.
 */
export function venusQuestIdsFromStructured(
  areaIds: readonly string[],
): ReadonlySet<string> | null {
  const panels = racePanels();
  if (panels === null) return null;
  const wanted = new Set(areaIds);
  const boardPanels: RaceBoardPanelSource[] = panels
    .filter((panel) => wanted.has(text(panel.RaceAreaId)))
    .map((panel) => ({
      RaceAreaId: text(panel.RaceAreaId),
      Number: Number(panel.Number ?? 0),
      Type: Number(panel.Type ?? 0),
      RaceQuestId: text(panel.RaceQuestId) || null,
      EventStoryEpisode: null,
      RequiredRacePointAmount: 0,
      RacePanelRewardId: null,
    }));
  return new Set(venusQuestIdsOfPanels(boardPanels));
}

/** Drops the caches; tests that swap `SUMIRE_DATA_DIR` call this. */
export function resetQuestMusicCache(): void {
  catalogCache = undefined;
  panelsCache = undefined;
}
