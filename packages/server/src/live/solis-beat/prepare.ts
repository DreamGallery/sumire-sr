import type { PreparedLiveInput } from '../input.ts';
import type { LiveDeckCardSkill } from '../types.ts';
import {
  newBattleLiveInput, newOpeningSkillStatus, newProvidedInitialLiveSkill, newSoloCardInput, newSoloLiveInput,
  newSoloMasterTables, type OpeningEfficacy, type OpeningTarget, type PlainSkillDetailTrigger,
  type ProvidedInitialLiveSkill, type QuestCharacterAdvantageRow, type SkillScoreAdvantage, type SkillScoreMusic,
  type SoloMasterTables, type SoloQuest, type SoloSetting, type TransitionMusicChart, type TransitionSkill, type UserCharacter,
} from './records.ts';
import { buildBattlePlayerScoreCandidates, prepareMaster } from './master.ts';
import { decodeRecord } from './wire.ts';

// SQL NULL represents a missing optional master field. The engine uses the
// original protobuf JSON names to distinguish an explicit zero from omission.
function masterFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(masterFields);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, v]) => !key.startsWith('__') && v != null)
    .map(([key, v]) => [key[0].toLowerCase() + key.slice(1), masterFields(v)]));
}

function row<T>(type: string, value: unknown): T {
  return decodeRecord(type, masterFields(value));
}

export type Supplements = Pick<SoloMasterTables,
  'MusicBeatRateOverrides' | 'MusicBeatRateUnverified' | 'QuestCriticalThresholds'>;

export function prepareMatch(input: PreparedLiveInput, supplements: Supplements) {
  if (input.Users.length !== 1 && input.Users.length !== 2) throw new Error('Live requires one or two teams');
  const quest = row<SoloQuest>('SoloQuest', input.Quest);
  const exercise = input.Users.length === 1 && input.Quest.AreaId === 'area-exercise' && quest.ID.startsWith('qt-exercise-');
  const beatRate = exercise ? input.BeatScoreCoefficientPermil ?? 0 : 0;
  if (!Number.isInteger(beatRate) || beatRate < 0 || beatRate > 4000) {
    throw new Error('Invalid exercise beat score coefficient');
  }
  // Only the engine's critical roll reads Technique. Leave the displayed deck
  // intact and allow CriticalRateUp to trigger in lessons without natural crits.
  const disableBaseCritical = exercise && input.DisableBaseCriticalRate === true;
  // Formation preparation already resolved both the stage and event bonus skills.
  quest.LiveBonusGroupID = '';
  const master = newSoloMasterTables({
    ...supplements,
    Setting: row<SoloSetting>('SoloSetting', input.Setting),
    ComboAdvantages: input.ComboAdvantages.map(v => row<SkillScoreAdvantage>('SkillScoreAdvantage', v)),
    AudienceAdv: input.AudienceAdvantages.map(v => row<SkillScoreAdvantage>('SkillScoreAdvantage', v)),
  });
  master.Quests.set(quest.ID, quest);
  master.Musics.set(input.music.Id, row<SkillScoreMusic>('SkillScoreMusic', input.music));
  if (input.referenceChart.length) master.MusicCharts.set(input.referenceChart[0].Id ?? '',
    input.referenceChart.map(v => row<TransitionMusicChart>('TransitionMusicChart', v)));
  master.MusicCharts.set(quest.MusicChartPatternID, input.Chart.map(v => row<TransitionMusicChart>('TransitionMusicChart', v)));
  if (input.Pressure.Id) master.QuestPressures.set(input.Pressure.Id, BigInt(input.Pressure.WeightPermil ?? 0));
  if (input.advantage?.Id) master.CharacterAdv.set(input.advantage.Id, row<QuestCharacterAdvantageRow>('QuestCharacterAdvantageRow', input.advantage));
  for (const char of input.characters) {
    master.Characters.set(char.Id, BigInt(char.Type ?? 0));
    const groupID = char.CharacterGroupId ?? '';
    const group = master.CharacterGroups.get(groupID) ?? new Map<string, boolean>();
    group.set(char.Id, true);
    master.CharacterGroups.set(groupID, group);
  }
  for (const [id, v] of input.Skills) master.Skills.set(id, row<TransitionSkill>('TransitionSkill', v));
  for (const [id, v] of input.Efficacies) master.Efficacies.set(id, row<OpeningEfficacy>('OpeningEfficacy', v));
  for (const [id, v] of input.Targets) master.Targets.set(id, row<OpeningTarget>('OpeningTarget', v));
  for (const [id, v] of input.Triggers) master.Triggers.set(id, row<PlainSkillDetailTrigger>('PlainSkillDetailTrigger', v));
  prepareMaster(master);

  function skillInput(ref: LiveDeckCardSkill, owner: number): ProvidedInitialLiveSkill {
    let id = ref.SkillId ?? '';
    const source = master.Skills.get(id);
    const skillLevel = BigInt(ref.SkillLevel ?? 0);
    const level = source?.Levels.find(v => v.Level === skillLevel);
    if (!source || !level) throw new Error(`Live skill level is missing: ${id}/${skillLevel}`);
    if (ref.RewrittenEfficacyIds?.some(Boolean)) {
      const rewrites = ref.RewrittenEfficacyIds;
      id += `:resolved:${owner}:${ref.Index}`;
      const details = level.Details.map((d, i) => ({ ...d, EfficacyID: rewrites[i] || d.EfficacyID }));
      master.Skills.set(id, { ...source, ID: id, Levels: [{ ...level, Details: details }] });
    }
    const possession = ref.PossessionType ?? 0;
    return newProvidedInitialLiveSkill({
      SkillID: id, SkillLevel: skillLevel, PossessionType: possession <= 2 ? possession : 0,
      Status: newOpeningSkillStatus({ SkillIndex: ref.Index ?? 0, RemainCount: level.LimitCount }),
    });
  }

  const audiences: bigint[] = [];
  const playerScoreCandidates = input.Users.length === 2 && input.playerAudienceCharacters
    ? buildBattlePlayerScoreCandidates(input.playerAudienceCharacters.map(char => row<UserCharacter>('UserCharacter', char)), master)
    : undefined;
  const bonusSkills: ProvidedInitialLiveSkill[][] = [];
  const cards = input.Users.flatMap((user, team) => {
    const deck = user.UserDeck;
    if (deck?.Cards?.length !== 5) throw new Error('Live requires five prepared cards per team');
    bonusSkills.push((deck.BonusSkills ?? []).map(ref => skillInput(ref, 999 + team)));
    return deck.Cards.map((card, slot) => {
      const index = team * 5 + slot + 1;
      const data = input.Cards.get(index);
      if (!data || card.Index !== index) throw new Error('Live card order does not match the formation');
      const bonus = (type: number) => BigInt(data.Bonuses.get(type) ?? 0);
      audiences.push(BigInt(card.AudienceAmount ?? 0));
      return newSoloCardInput({
        CardIndex: index, CardID: card.CardId ?? '', CharacterID: data.CharacterID,
        RoleType: BigInt(data.Type), InnateAttribute: data.Attribute - 1,
        Vocal: BigInt(card.Vocal ?? 0), Dance: BigInt(card.Dance ?? 0), Visual: BigInt(card.Visual ?? 0),
        Stamina: BigInt(card.StartStamina ?? card.Stamina ?? 0), MaxStamina: BigInt(card.Stamina ?? 0),
        Mental: BigInt(card.Mental ?? 0), Technique: disableBaseCritical ? 0n : BigInt(card.Technique ?? 0),
        StaticBeatBonus: bonus(18), StaticABonus: bonus(20), StaticSPBonus: bonus(22), StaticCritBonus: bonus(23),
        StaticFlatBeatAdd: bonus(17), StaticFlatAAdd: bonus(19), StaticFlatSPAdd: bonus(21),
        SkillCoolTimeReduction: [bonus(31), bonus(32), bonus(33)],
        LightFans: BigInt(data.LightFans), MiddleFans: BigInt(data.MiddleFans), HeavyFans: BigInt(data.HeavyFans),
        ScoreAudienceCandidate: team === 0 ? playerScoreCandidates?.get(data.CharacterID) : undefined,
        StrengthModifiers: data.StrengthModifiers.flatMap(m => m.StatusTypes.map(status => ({
          EffectType: BigInt(m.Type), StatusEffectType: status, Value: BigInt(m.Amount),
        }))),
        Skills: (card.Skills ?? []).map(ref => skillInput(ref, index)),
      });
    });
  });
  const common = {
    QuestID: quest.ID, RNGSeed: BigInt.asIntN(64, input.Seed), Cards: cards,
    CardAudiences: audiences, HasCardAudiences: true, TotalAudience: audiences.reduce((a, b) => a + b, 0n),
  };
  return input.Users.length === 1
    ? { mode: 'solo' as const, master, input: newSoloLiveInput({
      ...common, LiveBonusSkills: bonusSkills[0], BeatRatePermille: BigInt(beatRate),
    }) }
    : { mode: 'battle' as const, master, input: newBattleLiveInput({ ...common, LiveBonusSkills: bonusSkills }) };
}
