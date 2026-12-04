import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  newOpeningSkillStatus, newProvidedInitialLiveSkill, newSoloMasterTables,
  type AccountSnapshot, type CardDefinition, type CharacterDefinition, type LiveBonusGroupRow,
  type OpeningEfficacy, type OpeningTarget, type PlainSkillDetailTrigger, type ProvidedInitialLiveSkill,
  type SkillScoreMusic, type SoloMasterTables, type SoloQuest, type SoloSetting,
  type TransitionMusicChart, type TransitionSkill, type UserCharacter,
} from './records.ts';
import { computeAudienceCandidate } from './parameters.ts';
import { decimalInt64, invalid, unsupported } from './masterErrors.ts';
import { decodeRecord, parseExactJSON } from './wire.ts';

export * from './statusRules.ts';
export { computeSoloStatusValue, parseBattleEfficacy, parseEfficacyForLive, parseSoloEfficacy } from './efficacy.ts';

function typeSet(ids: bigint[]): Map<number, boolean> {
  return new Map(ids.map((id) => [Number(BigInt.asIntN(32, id)), true]));
}

/** Rebuild the classifications for a file-backed or per-match master snapshot. */
export function prepareMaster(master: SoloMasterTables): void {
  const setting = master.Setting;
  master.StrengthSt = typeSet(setting.StatusEffectTypeStrengthList);
  master.WeaknessDownSt = typeSet(setting.StatusEffectTypeWeaknessDownList);
  master.WeaknessOtherSt = typeSet(setting.StatusEffectTypeWeaknessOtherList);
  master.WeaknessSt = new Map([...master.WeaknessDownSt, ...master.WeaknessOtherSt]);
  master.WeaknessEff = typeSet([...setting.SkillEfficacyTypeWeaknessDownList, ...setting.SkillEfficacyTypeWeaknessOtherList]);
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('JSON', 'expected an object');
  return value as Record<string, unknown>;
}

function integer(value: unknown): bigint {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw invalid('integer', 'expected an exact integer');
  const token = String(value);
  if (!/^-?\d+$/.test(token)) throw invalid('integer', 'only decimal integers are supported');
  const result = decimalInt64(token);
  if (result === undefined) throw unsupported('integer', 'value exceeds int64');
  return result;
}

/** Load decoded master tables for offline simulation, once per master version. */
export function loadSoloMasterTables(masterDir: string): SoloMasterTables {
  function rows(table: string, optional = false): unknown[] {
    let raw: string;
    try {
      raw = readFileSync(join(masterDir, table + '.json'), 'utf8');
    } catch (err) {
      if (optional && (err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const value = parseExactJSON(raw);
    if (!Array.isArray(value)) throw invalid(table, 'expected rows');
    return value;
  }
  function list<T>(table: string, type: string, optional = false): T[] {
    return rows(table, optional).map((row) => decodeRecord<T>(type, row));
  }
  function byID<T extends { ID: string }>(table: string, type: string, optional = false): Map<string, T> {
    return new Map(list<T>(table, type, optional).map((row) => [row.ID, row]));
  }

  const [setting] = list<SoloSetting>('Setting', 'SoloSetting');
  if (!setting) throw invalid('Setting', 'empty Setting.json');
  const master = newSoloMasterTables({ Setting: setting });
  prepareMaster(master);
  master.Quests = byID<SoloQuest>('Quest', 'SoloQuest');
  for (const raw of rows('QuestPressure')) {
    const row = object(raw);
    master.QuestPressures.set(String(row.id ?? row.Id ?? ''), integer(row.weightPermil ?? row.WeightPermil ?? 0));
  }
  master.Musics = byID<SkillScoreMusic>('Music', 'SkillScoreMusic');
  for (const chart of list<TransitionMusicChart>('MusicChartPattern', 'TransitionMusicChart')) {
    const group = master.MusicCharts.get(chart.ID);
    if (group) group.push(chart);
    else master.MusicCharts.set(chart.ID, [chart]);
  }
  master.ComboAdvantages = list('ComboAdvantage', 'SkillScoreAdvantage');
  master.AudienceAdv = list('QuestAudienceAdvantage', 'SkillScoreAdvantage');
  master.Skills = byID<TransitionSkill>('Skill', 'TransitionSkill');
  master.Efficacies = byID<OpeningEfficacy>('SkillEfficacy', 'OpeningEfficacy');
  master.Targets = byID<OpeningTarget>('SkillTarget', 'OpeningTarget');
  master.Triggers = byID<PlainSkillDetailTrigger>('SkillTrigger', 'PlainSkillDetailTrigger');
  for (const raw of rows('CharacterGroup', true)) {
    const row = object(raw);
    const members = new Map<string, boolean>();
    const mappings = row.mappings ?? row.Mappings ?? [];
    if (!Array.isArray(mappings)) throw invalid('CharacterGroup', 'expected mappings');
    for (const item of mappings) {
      const mapping = object(item);
      const id = String(mapping.characterId ?? mapping.CharacterId ?? '');
      if (id) members.set(id, true);
    }
    master.CharacterGroups.set(String(row.id ?? row.Id ?? ''), members);
  }
  for (const row of list<LiveBonusGroupRow>('LiveBonusGroup', 'LiveBonusGroupRow', true)) {
    master.LiveBonusGroups.set(row.GroupID, row.LiveBonusIDs);
  }
  master.LiveBonuses = byID('LiveBonus', 'LiveBonusRow', true);
  master.LiveAbilities = byID('LiveAbility', 'LiveAbilityRow', true);
  master.CharacterAdv = byID('QuestCharacterAdvantage', 'QuestCharacterAdvantageRow', true);
  for (const row of list<CharacterDefinition>('Character', 'CharacterDefinition', true)) {
    master.Characters.set(row.ID, row.Type);
  }
  return master;
}

export function loadMusicBeatRateSupplement(path: string, master: SoloMasterTables): void {
  const raw = object(parseExactJSON(readFileSync(path, 'utf8')));
  const entries = Object.entries(object(raw.legacy_overrides ?? {}));
  if (!entries.length) throw invalid('MusicSupplement', 'music supplement contains no legacy_overrides');
  const overrides = new Map<string, bigint>();
  for (const [id, data] of entries) {
    if (!id.trim()) throw invalid('MusicSupplement', 'empty musicId key in legacy_overrides');
    let rate: bigint;
    try {
      rate = integer(data !== null && typeof data === 'object' ? object(data).beat_rate_permille : data);
    } catch {
      throw invalid('MusicSupplement', 'invalid beat_rate_permille entry for ' + id);
    }
    if (rate <= 0n) throw invalid('MusicSupplement', 'non-positive beat_rate_permille override for ' + id);
    overrides.set(id, rate);
  }
  const unverified = new Map<string, string>();
  for (const [id, reason] of Object.entries(object(raw.unverified_legacy_musics ?? {}))) {
    if (typeof reason !== 'string') throw invalid('MusicSupplement', 'invalid reason for ' + id);
    if (id.trim()) unverified.set(id, reason);
  }
  master.MusicBeatRateOverrides = overrides;
  master.MusicBeatRateUnverified = unverified;
}

export function loadQuestCriticalThresholdSupplement(path: string, master: SoloMasterTables): void {
  const raw = object(parseExactJSON(readFileSync(path, 'utf8')));
  const overrides = new Map<string, bigint>();
  for (const [id, value] of Object.entries(object(raw.quest_overrides ?? {}))) {
    if (!id.trim()) throw invalid('QuestCriticalSupplement', 'empty questId key in quest_overrides');
    const threshold = integer(value);
    if (threshold <= 0n) throw invalid('QuestCriticalSupplement', 'non-positive critical_threshold override for ' + id);
    overrides.set(id, threshold);
  }
  master.QuestCriticalThresholds = overrides;
}

export function derivePrestartBeatRatePermille(quest: SoloQuest, master: SoloMasterTables): [bigint, string] {
  if (!quest.MusicID) throw invalid('Quest', 'quest ' + quest.ID + ' missing musicId for beat_rate_permille derivation');
  const rate = master.MusicBeatRateOverrides.get(quest.MusicID);
  if (rate !== undefined) {
    if (rate <= 0n) throw invalid('MusicSupplement', 'non-positive beat_rate_permille override for ' + quest.MusicID);
    return [rate, 'legacy_override'];
  }
  const reason = master.MusicBeatRateUnverified.get(quest.MusicID);
  if (reason !== undefined) throw unsupported('Music', 'unverified pre-Mar-2023 beat_rate_permille for ' + quest.MusicID + ': ' + reason);
  const patternID = quest.MusicChartPatternID;
  const hasChart = (id: string) => (master.MusicCharts.get(id)?.length ?? 0) > 0;
  let pattern = patternID.endsWith('-001') && hasChart(patternID) ? patternID : '';
  if (!pattern) {
    for (const row of master.Quests.values()) {
      const id = row.MusicChartPatternID;
      if (row.MusicID === quest.MusicID && id.endsWith('-001') && hasChart(id) && (!pattern || id < pattern)) pattern = id;
    }
  }
  if (!pattern && patternID.endsWith('-002')) {
    const first = patternID.slice(0, -4) + '-001';
    if (hasChart(first)) pattern = first;
  }
  if (!pattern && hasChart(patternID)) pattern = patternID;
  if (!pattern) throw invalid('MusicChartPattern', 'missing chart pattern for beat_rate_permille derivation on quest ' + quest.ID);
  const beats = BigInt(master.MusicCharts.get(pattern)!.filter((chart) => chart.Type === 1n).length);
  if (!beats) throw invalid('MusicChartPattern', 'no type-1 beats in ' + pattern + ' for beat_rate_permille derivation');
  return [(16000n + beats + 1n) / (2n * (beats + 1n)), 'formula'];
}

export function resolveLiveBonusSkills(groupID: string, master: SoloMasterTables): ProvidedInitialLiveSkill[] {
  if (!groupID) return [];
  const ids = master.LiveBonusGroups.get(groupID);
  if (!ids) throw invalid('LiveBonusGroup', 'missing LiveBonusGroup ' + groupID);
  return ids.map((id, index) => {
    const bonus = master.LiveBonuses.get(id);
    if (!bonus) throw invalid('LiveBonus', 'missing LiveBonus ' + id);
    const ability = master.LiveAbilities.get(bonus.LiveAbilityID);
    if (!ability) throw invalid('LiveAbility', 'missing LiveAbility ' + bonus.LiveAbilityID);
    const level = ability.Levels.find((row) => row.Level === bonus.LiveAbilityLevel);
    if (!level) throw invalid('LiveAbility', 'missing LiveAbility level for ' + bonus.LiveAbilityID);
    if ((level.Type !== 0n && level.Type !== 13n) || !level.SkillID) throw unsupported('LiveBonus', 'unsupported non-skill LiveAbility ' + bonus.LiveAbilityID);
    const skill = master.Skills.get(level.SkillID);
    if (!skill) throw invalid('Skill', 'missing LiveBonus skill ' + level.SkillID);
    const skillLevel = skill.Levels.find((row) => row.Level === bonus.LiveAbilityLevel);
    if (!skillLevel) throw invalid('SkillLevel', 'missing LiveBonus SkillLevel for ' + level.SkillID);
    return newProvidedInitialLiveSkill({
      SkillID: level.SkillID, SkillLevel: bonus.LiveAbilityLevel,
      Status: newOpeningSkillStatus({ SkillIndex: 3001 + index, RemainCount: skillLevel.LimitCount }),
    });
  });
}

function normalAudienceCandidate(normal: UserCharacter[], setting: SoloSetting): bigint {
  const mean = (key: 'LightFanAmount' | 'MiddleFanAmount' | 'HeavyFanAmount') =>
    normal.reduce((total, row) => BigInt.asIntN(64, total + row[key]), 0n) / BigInt(normal.length);
  return computeAudienceCandidate(mean('LightFanAmount'), mean('MiddleFanAmount'), mean('HeavyFanAmount'),
    setting.LiveLightFanAmountWeightPermil, setting.LiveMiddleFanAmountWeightPermil, setting.LiveHeavyFanAmountWeightPermil,
    setting.LiveMinimumGuaranteedAudienceAmount);
}

export function buildBattlePlayerScoreCandidates(characters: UserCharacter[], master: SoloMasterTables): Map<string, bigint> {
  const normal = characters.filter(row => master.Characters.get(row.CharacterID) === 1n);
  const candidates = new Map<string, bigint>();
  if (!normal.length) return candidates;
  for (const row of normal) {
    if (row.fields?.has('audienceCandidateAmount') || row.AudienceCandidateAmount !== 0n) {
      candidates.set(row.CharacterID, row.AudienceCandidateAmount);
    }
  }
  const average = normalAudienceCandidate(normal, master.Setting);
  for (const [id, kind] of master.Characters) {
    if (kind === 3n || kind === 4n) candidates.set(id, average);
  }
  return candidates;
}

export function buildSoloAudienceCandidates(
  account: AccountSnapshot, master: SoloMasterTables, deckNumber: bigint, cards: Map<string, CardDefinition>,
): bigint[] {
  if (!master.Characters.size) throw invalid('Character', 'Character master table is required');
  const deck = new Map(account.DeckPositions.filter((p) => p.Number === deckNumber).map((p) => [p.Position, p.CardID]));
  const characters = new Map(account.Characters.map((row) => [row.CharacterID, row]));
  const normal = account.Characters.filter((row) => master.Characters.get(row.CharacterID) === 1n);
  if (!normal.length) throw invalid('UserCharacter', 'no normal characters in AccountSnapshot');
  const average = normalAudienceCandidate(normal, master.Setting);
  return Array.from({ length: 5 }, (_, i) => {
    const id = deck.get(BigInt(i + 1));
    if (id === undefined) throw invalid('DeckPosition', 'missing position for deck');
    const meta = cards.get(id);
    if (!meta) throw invalid('Card', 'unknown deck cardId ' + id);
    if (master.Characters.get(meta.CharacterID) !== 1n) return average;
    const character = characters.get(meta.CharacterID);
    if (!character) throw invalid('UserCharacter', 'missing character ' + meta.CharacterID);
    return character.AudienceCandidateAmount;
  });
}
