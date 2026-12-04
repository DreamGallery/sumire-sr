// Typed match records for SolisBeatEngine. Integer scores and factors retain their signed 64-bit precision.

export interface AccountSnapshot {
  Cards: UserCard[];
  DeckPositions: DeckPosition[];
  Characters: UserCharacter[];
  Staffs: UserStaff[];
  Photos: UserPhoto[];
  fields: Set<string> | undefined;
}

export function newAccountSnapshot(values: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    Cards: [],
    DeckPositions: [],
    Characters: [],
    Staffs: [],
    Photos: [],
    fields: undefined,
    ...values,
  };
}

export interface UserCard {
  CardID: string;
  Level: bigint;
  BaseLevel: bigint;
  Rarity: bigint;
  Dance: bigint;
  Vocal: bigint;
  Visual: bigint;
  Stamina: bigint;
  Mental: bigint;
  Technique: bigint;
  BaseDance: bigint;
  BaseVocal: bigint;
  BaseVisual: bigint;
  BaseStamina: bigint;
  LiveAbilityID: string;
  LiveAbilityLevel: bigint;
  PhotoEquipableCount: bigint;
  SkillID1: string;
  SkillID2: string;
  SkillID3: string;
  SkillID4: string;
  SkillLevel1: bigint;
  SkillLevel2: bigint;
  SkillLevel3: bigint;
  SkillLevel4: bigint;
  fields: Set<string> | undefined;
}

export function newUserCard(values: Partial<UserCard> = {}): UserCard {
  return {
    CardID: '',
    Level: 0n,
    BaseLevel: 0n,
    Rarity: 0n,
    Dance: 0n,
    Vocal: 0n,
    Visual: 0n,
    Stamina: 0n,
    Mental: 0n,
    Technique: 0n,
    BaseDance: 0n,
    BaseVocal: 0n,
    BaseVisual: 0n,
    BaseStamina: 0n,
    LiveAbilityID: '',
    LiveAbilityLevel: 0n,
    PhotoEquipableCount: 0n,
    SkillID1: '',
    SkillID2: '',
    SkillID3: '',
    SkillID4: '',
    SkillLevel1: 0n,
    SkillLevel2: 0n,
    SkillLevel3: 0n,
    SkillLevel4: 0n,
    fields: undefined,
    ...values,
  };
}

export interface DeckPosition {
  Number: bigint;
  Position: bigint;
  CardID: string;
  Part1AccessoryID: string;
  Part2AccessoryID: string;
  PhotoIDs: string[];
  fields: Set<string> | undefined;
}

export function newDeckPosition(values: Partial<DeckPosition> = {}): DeckPosition {
  return {
    Number: 0n,
    Position: 0n,
    CardID: '',
    Part1AccessoryID: '',
    Part2AccessoryID: '',
    PhotoIDs: [],
    fields: undefined,
    ...values,
  };
}

export interface UserCharacter {
  CharacterID: string;
  CompanyEnjoyPoint: bigint;
  CompanyBonusParameterInfos: CompanyParameterBonus[];
  LightFanAmount: bigint;
  MiddleFanAmount: bigint;
  HeavyFanAmount: bigint;
  AudienceCandidateAmount: bigint;
  fields: Set<string> | undefined;
}

export function newUserCharacter(values: Partial<UserCharacter> = {}): UserCharacter {
  return {
    CharacterID: '',
    CompanyEnjoyPoint: 0n,
    CompanyBonusParameterInfos: [],
    LightFanAmount: 0n,
    MiddleFanAmount: 0n,
    HeavyFanAmount: 0n,
    AudienceCandidateAmount: 0n,
    fields: undefined,
    ...values,
  };
}

export interface CompanyParameterBonus {
  ParameterType: bigint;
  UpPermille: bigint;
  fields: Set<string> | undefined;
}

export function newCompanyParameterBonus(values: Partial<CompanyParameterBonus> = {}): CompanyParameterBonus {
  return {
    ParameterType: 0n,
    UpPermille: 0n,
    fields: undefined,
    ...values,
  };
}

export interface UserStaff {
  ParameterType: bigint;
  Level: bigint;
  fields: Set<string> | undefined;
}

export function newUserStaff(values: Partial<UserStaff> = {}): UserStaff {
  return {
    ParameterType: 0n,
    Level: 0n,
    fields: undefined,
    ...values,
  };
}

export interface UserPhoto {
  PhotoID: string;
  CharacterIDs: string[];
  Abilities: UserPhotoAbility[];
  fields: Set<string> | undefined;
}

export function newUserPhoto(values: Partial<UserPhoto> = {}): UserPhoto {
  return {
    PhotoID: '',
    CharacterIDs: [],
    Abilities: [],
    fields: undefined,
    ...values,
  };
}

export interface UserPhotoAbility {
  PhotoAbilityID: string;
  EffectValue: bigint;
  IsAvailable: boolean;
  fields: Set<string> | undefined;
}

export function newUserPhotoAbility(values: Partial<UserPhotoAbility> = {}): UserPhotoAbility {
  return {
    PhotoAbilityID: '',
    EffectValue: 0n,
    IsAvailable: false,
    fields: undefined,
    ...values,
  };
}

export interface MasterTables {
  Settings: Setting[];
  Cards: CardDefinition[];
  CardParameters: CardParameter[];
  CardRarities: CardRarity[];
  LiveAbilities: LiveAbility[];
  StaffLevels: StaffLevel[];
  Accessories: Accessory[];
  PhotoAbilities: PhotoAbility[];
  PhotoTargets: PhotoAbilityTarget[];
  Characters: CharacterDefinition[];
  CompanyEnjoyCharacterLevels: CompanyEnjoyCharacterLevel[];
  Quests: TransitionQuest[];
  MusicCharts: TransitionMusicChart[];
  Skills: TransitionSkill[];
  SkillEfficacies: TransitionSkillEfficacy[];
  fields: Set<string> | undefined;
}

export function newMasterTables(values: Partial<MasterTables> = {}): MasterTables {
  return {
    Settings: [],
    Cards: [],
    CardParameters: [],
    CardRarities: [],
    LiveAbilities: [],
    StaffLevels: [],
    Accessories: [],
    PhotoAbilities: [],
    PhotoTargets: [],
    Characters: [],
    CompanyEnjoyCharacterLevels: [],
    Quests: [],
    MusicCharts: [],
    Skills: [],
    SkillEfficacies: [],
    fields: undefined,
    ...values,
  };
}

export interface Setting {
  CardDefaultMental: bigint;
  CardDefaultTechnique: bigint;
  LiveMaxParameterBonusPermille: bigint;
  LiveLightFanAmountWeightPermille: bigint;
  LiveMiddleFanAmountWeightPermille: bigint;
  LiveHeavyFanAmountWeightPermille: bigint;
  LiveMinimumGuaranteedAudienceAmount: bigint;
  SkillEfficacyTypeStrengthList: bigint[];
  SkillEfficacyTypeWeaknessDownList: bigint[];
  SkillEfficacyTypeWeaknessOtherList: bigint[];
  StatusEffectTypeWeaknessDownList: bigint[];
  StatusEffectTypeWeaknessOtherList: bigint[];
  fields: Set<string> | undefined;
}

export function newSetting(values: Partial<Setting> = {}): Setting {
  return {
    CardDefaultMental: 0n,
    CardDefaultTechnique: 0n,
    LiveMaxParameterBonusPermille: 0n,
    LiveLightFanAmountWeightPermille: 0n,
    LiveMiddleFanAmountWeightPermille: 0n,
    LiveHeavyFanAmountWeightPermille: 0n,
    LiveMinimumGuaranteedAudienceAmount: 0n,
    SkillEfficacyTypeStrengthList: [],
    SkillEfficacyTypeWeaknessDownList: [],
    SkillEfficacyTypeWeaknessOtherList: [],
    StatusEffectTypeWeaknessDownList: [],
    StatusEffectTypeWeaknessOtherList: [],
    fields: undefined,
    ...values,
  };
}

export interface CardDefinition {
  ID: string;
  CharacterID: string;
  Type: bigint;
  CardParameterID: string;
  LiveAbilityID: string;
  DanceRatioPermille: bigint;
  VocalRatioPermille: bigint;
  VisualRatioPermille: bigint;
  StaminaRatioPermille: bigint;
  fields: Set<string> | undefined;
}

export function newCardDefinition(values: Partial<CardDefinition> = {}): CardDefinition {
  return {
    ID: '',
    CharacterID: '',
    Type: 0n,
    CardParameterID: '',
    LiveAbilityID: '',
    DanceRatioPermille: 0n,
    VocalRatioPermille: 0n,
    VisualRatioPermille: 0n,
    StaminaRatioPermille: 0n,
    fields: undefined,
    ...values,
  };
}

export interface CardParameter {
  ID: string;
  Level: bigint;
  Value: bigint;
  StaminaValue: bigint;
  fields: Set<string> | undefined;
}

export function newCardParameter(values: Partial<CardParameter> = {}): CardParameter {
  return {
    ID: '',
    Level: 0n,
    Value: 0n,
    StaminaValue: 0n,
    fields: undefined,
    ...values,
  };
}

export interface CardRarity {
  Rarity: bigint;
  ParameterBonusPermille: bigint;
  fields: Set<string> | undefined;
}

export function newCardRarity(values: Partial<CardRarity> = {}): CardRarity {
  return {
    Rarity: 0n,
    ParameterBonusPermille: 0n,
    fields: undefined,
    ...values,
  };
}

export interface LiveAbility {
  ID: string;
  Levels: LiveAbilityLevel[];
  fields: Set<string> | undefined;
}

export function newLiveAbility(values: Partial<LiveAbility> = {}): LiveAbility {
  return {
    ID: '',
    Levels: [],
    fields: undefined,
    ...values,
  };
}

export interface LiveAbilityLevel {
  Level: bigint;
  Type: bigint;
  Value: bigint;
  SkillID: string;
  MoodType: bigint;
  fields: Set<string> | undefined;
}

export function newLiveAbilityLevel(values: Partial<LiveAbilityLevel> = {}): LiveAbilityLevel {
  return {
    Level: 0n,
    Type: 0n,
    Value: 0n,
    SkillID: '',
    MoodType: 0n,
    fields: undefined,
    ...values,
  };
}

export interface StaffLevel {
  ParameterType: bigint;
  Level: bigint;
  Advantage: bigint;
  fields: Set<string> | undefined;
}

export function newStaffLevel(values: Partial<StaffLevel> = {}): StaffLevel {
  return {
    ParameterType: 0n,
    Level: 0n,
    Advantage: 0n,
    fields: undefined,
    ...values,
  };
}

export interface Accessory {
  ID: string;
  CharacterID: string;
  CharacterGroupID: string;
  Param1Type: bigint;
  Param1Value: bigint;
  Param1Permille: bigint;
  Param2Type: bigint;
  Param2Value: bigint;
  Param2Permille: bigint;
  fields: Set<string> | undefined;
}

export function newAccessory(values: Partial<Accessory> = {}): Accessory {
  return {
    ID: '',
    CharacterID: '',
    CharacterGroupID: '',
    Param1Type: 0n,
    Param1Value: 0n,
    Param1Permille: 0n,
    Param2Type: 0n,
    Param2Value: 0n,
    Param2Permille: 0n,
    fields: undefined,
    ...values,
  };
}

export interface PhotoAbility {
  ID: string;
  AbilityType: bigint;
  AbilityTargetID: string;
  ConditionCardType: bigint;
  ConditionLiveType: bigint;
  SkillID: string;
  MoodType: bigint;
  StatusEffectType: bigint;
  fields: Set<string> | undefined;
}

export function newPhotoAbility(values: Partial<PhotoAbility> = {}): PhotoAbility {
  return {
    ID: '',
    AbilityType: 0n,
    AbilityTargetID: '',
    ConditionCardType: 0n,
    ConditionLiveType: 0n,
    SkillID: '',
    MoodType: 0n,
    StatusEffectType: 0n,
    fields: undefined,
    ...values,
  };
}

export interface PhotoAbilityTarget {
  ID: string;
  Type: bigint;
  TargetID: string;
  fields: Set<string> | undefined;
}

export function newPhotoAbilityTarget(values: Partial<PhotoAbilityTarget> = {}): PhotoAbilityTarget {
  return {
    ID: '',
    Type: 0n,
    TargetID: '',
    fields: undefined,
    ...values,
  };
}

export interface CharacterDefinition {
  ID: string;
  Type: bigint;
  fields: Set<string> | undefined;
}

export function newCharacterDefinition(values: Partial<CharacterDefinition> = {}): CharacterDefinition {
  return {
    ID: '',
    Type: 0n,
    fields: undefined,
    ...values,
  };
}

export interface CompanyEnjoyCharacterLevel {
  LevelKey: bigint;
  RequiredPoint: bigint;
  ParameterType: bigint;
  UpPermille: bigint;
  fields: Set<string> | undefined;
}

export function newCompanyEnjoyCharacterLevel(values: Partial<CompanyEnjoyCharacterLevel> = {}): CompanyEnjoyCharacterLevel {
  return {
    LevelKey: 0n,
    RequiredPoint: 0n,
    ParameterType: 0n,
    UpPermille: 0n,
    fields: undefined,
    ...values,
  };
}

export interface BuildOptions {
  LiveType: bigint;
}

export function newBuildOptions(values: Partial<BuildOptions> = {}): BuildOptions {
  return {
    LiveType: 0n,
    ...values,
  };
}

export interface ParameterValues {
  Dance: bigint;
  Vocal: bigint;
  Visual: bigint;
  Stamina: bigint;
  Mental: bigint;
  Technique: bigint;
}

export function newParameterValues(values: Partial<ParameterValues> = {}): ParameterValues {
  return {
    Dance: 0n,
    Vocal: 0n,
    Visual: 0n,
    Stamina: 0n,
    Mental: 0n,
    Technique: 0n,
    ...values,
  };
}

export interface BonusContribution {
  SourceKind: string;
  SourceID: string;
  Parameter: string;
  Permille: bigint;
  Flat: bigint;
  SourceCardID: string;
  SourcePosition: bigint | undefined;
}

export function newBonusContribution(values: Partial<BonusContribution> = {}): BonusContribution {
  return {
    SourceKind: '',
    SourceID: '',
    Parameter: '',
    Permille: 0n,
    Flat: 0n,
    SourceCardID: '',
    SourcePosition: undefined,
    ...values,
  };
}

export interface NonParameterEffect {
  SourceKind: string;
  SourceID: string;
  EffectType: bigint;
  Value: bigint;
  SourceCardID: string;
  SourcePosition: bigint | undefined;
  TargetPositions: bigint[];
  PhotoID: string;
  SkillID: string;
  MoodType: bigint;
  StatusEffectType: bigint;
  ConditionCardType: bigint;
  ConditionLiveType: bigint;
  ConditionSatisfied: boolean;
}

export function newNonParameterEffect(values: Partial<NonParameterEffect> = {}): NonParameterEffect {
  return {
    SourceKind: '',
    SourceID: '',
    EffectType: 0n,
    Value: 0n,
    SourceCardID: '',
    SourcePosition: undefined,
    TargetPositions: [],
    PhotoID: '',
    SkillID: '',
    MoodType: 0n,
    StatusEffectType: 0n,
    ConditionCardType: 0n,
    ConditionLiveType: 0n,
    ConditionSatisfied: false,
    ...values,
  };
}

export interface ScoreBonusValues {
  BeatAdd: bigint;
  BeatMultiplyPermille: bigint;
  ActiveSkillAdd: bigint;
  ActiveSkillMultiplyPermille: bigint;
  SpecialSkillAdd: bigint;
  SpecialSkillMultiplyPermille: bigint;
  CriticalScoreMultiplyPermille: bigint;
  AudienceAmountUpPermille: bigint;
}

export function newScoreBonusValues(values: Partial<ScoreBonusValues> = {}): ScoreBonusValues {
  return {
    BeatAdd: 0n,
    BeatMultiplyPermille: 0n,
    ActiveSkillAdd: 0n,
    ActiveSkillMultiplyPermille: 0n,
    SpecialSkillAdd: 0n,
    SpecialSkillMultiplyPermille: 0n,
    CriticalScoreMultiplyPermille: 0n,
    AudienceAmountUpPermille: 0n,
    ...values,
  };
}

export interface DeckCardAttributes {
  Position: bigint;
  CardID: string;
  CharacterID: string;
  CardType: bigint;
  Level: bigint;
  RawParameters: ParameterValues;
  Parameters: ParameterValues;
  Bonuses: BonusContribution[];
  ScoreBonuses: ScoreBonusValues;
}

export function newDeckCardAttributes(values: Partial<DeckCardAttributes> = {}): DeckCardAttributes {
  return {
    Position: 0n,
    CardID: '',
    CharacterID: '',
    CardType: 0n,
    Level: 0n,
    RawParameters: newParameterValues(),
    Parameters: newParameterValues(),
    Bonuses: [],
    ScoreBonuses: newScoreBonusValues(),
    ...values,
  };
}

export interface DeckAttributes {
  DeckNumber: bigint;
  Cards: DeckCardAttributes[];
  NonParameterEffects: NonParameterEffect[];
  ParameterBonusCap: bigint;
  Rules: string[];
}

export function newDeckAttributes(values: Partial<DeckAttributes> = {}): DeckAttributes {
  return {
    DeckNumber: 0n,
    Cards: [],
    NonParameterEffects: [],
    ParameterBonusCap: 0n,
    Rules: [],
    ...values,
  };
}

export interface AudienceCardCandidate {
  Position: bigint;
  CardID: string;
  CharacterID: string;
  RawCandidate: bigint;
  ClientModifiedCandidate: bigint;
  UsesNormalCharacterAverage: boolean;
}

export function newAudienceCardCandidate(values: Partial<AudienceCardCandidate> = {}): AudienceCardCandidate {
  return {
    Position: 0n,
    CardID: '',
    CharacterID: '',
    RawCandidate: 0n,
    ClientModifiedCandidate: 0n,
    UsesNormalCharacterAverage: false,
    ...values,
  };
}

export interface AudienceCandidates {
  DeckNumber: bigint;
  Cards: AudienceCardCandidate[];
  NormalCharacterAverageCandidate: bigint;
  ServerAllocationSupported: boolean;
}

export function newAudienceCandidates(values: Partial<AudienceCandidates> = {}): AudienceCandidates {
  return {
    DeckNumber: 0n,
    Cards: [],
    NormalCharacterAverageCandidate: 0n,
    ServerAllocationSupported: false,
    ...values,
  };
}

export interface TransitionQuest {
  ID: string;
  MusicChartPatternID: string;
  SkillStaminaWeightPermille: bigint;
  StaminaRecoveryWeightPermille: bigint;
  MentalThreshold: bigint;
  QuestPressureID: string;
  LiveBonusGroupID: string;
  fields: Set<string> | undefined;
}

export function newTransitionQuest(values: Partial<TransitionQuest> = {}): TransitionQuest {
  return {
    ID: '',
    MusicChartPatternID: '',
    SkillStaminaWeightPermille: 0n,
    StaminaRecoveryWeightPermille: 0n,
    MentalThreshold: 0n,
    QuestPressureID: '',
    LiveBonusGroupID: '',
    fields: undefined,
    ...values,
  };
}

export interface TransitionMusicChart {
  ID: string;
  Number: bigint;
  Type: bigint;
  Position: bigint;
  fields: Set<string> | undefined;
}

export function newTransitionMusicChart(values: Partial<TransitionMusicChart> = {}): TransitionMusicChart {
  return {
    ID: '',
    Number: 0n,
    Type: 0n,
    Position: 0n,
    fields: undefined,
    ...values,
  };
}

export interface TransitionSkill {
  ID: string;
  CategoryType: bigint;
  Levels: TransitionSkillLevel[];
  fields: Set<string> | undefined;
}

export function newTransitionSkill(values: Partial<TransitionSkill> = {}): TransitionSkill {
  return {
    ID: '',
    CategoryType: 0n,
    Levels: [],
    fields: undefined,
    ...values,
  };
}

export interface TransitionSkillLevel {
  Level: bigint;
  CoolTime: bigint;
  Stamina: bigint;
  StaminaPermille: bigint;
  ProbabilityPermille: bigint;
  LimitCount: bigint;
  TriggerID: string;
  Details: TransitionSkillDetail[];
  fields: Set<string> | undefined;
}

export function newTransitionSkillLevel(values: Partial<TransitionSkillLevel> = {}): TransitionSkillLevel {
  return {
    Level: 0n,
    CoolTime: 0n,
    Stamina: 0n,
    StaminaPermille: 0n,
    ProbabilityPermille: 0n,
    LimitCount: 0n,
    TriggerID: '',
    Details: [],
    fields: undefined,
    ...values,
  };
}

export interface TransitionSkillDetail {
  EfficacyID: string;
  TriggerID: string;
  fields: Set<string> | undefined;
}

export function newTransitionSkillDetail(values: Partial<TransitionSkillDetail> = {}): TransitionSkillDetail {
  return {
    EfficacyID: '',
    TriggerID: '',
    fields: undefined,
    ...values,
  };
}

export interface TransitionSkillEfficacy {
  ID: string;
  Type: bigint;
  fields: Set<string> | undefined;
}

export function newTransitionSkillEfficacy(values: Partial<TransitionSkillEfficacy> = {}): TransitionSkillEfficacy {
  return {
    ID: '',
    Type: 0n,
    fields: undefined,
    ...values,
  };
}

export interface PlainSkillDetailTrigger {
  ID: string;
  Type: bigint;
  CharacterIDs: string[];
  fields: Set<string> | undefined;
}

export function newPlainSkillDetailTrigger(values: Partial<PlainSkillDetailTrigger> = {}): PlainSkillDetailTrigger {
  return {
    ID: '',
    Type: 0n,
    CharacterIDs: [],
    fields: undefined,
    ...values,
  };
}

export interface OpeningTarget {
  ID: string;
  Type: bigint;
  IsOpponent: boolean;
  fields: Set<string> | undefined;
}

export function newOpeningTarget(values: Partial<OpeningTarget> = {}): OpeningTarget {
  return {
    ID: '',
    Type: 0n,
    IsOpponent: false,
    fields: undefined,
    ...values,
  };
}

export interface OpeningEfficacy {
  ID: string;
  Type: bigint;
  Name: string;
  Description: string;
  ShortDescription: string;
  Grade: bigint;
  MaxGrade: bigint;
  LimitBreakMaxGrade: bigint;
  SkillTargetID: string;
  fields: Set<string> | undefined;
}

export function newOpeningEfficacy(values: Partial<OpeningEfficacy> = {}): OpeningEfficacy {
  return {
    ID: '',
    Type: 0n,
    Name: '',
    Description: '',
    ShortDescription: '',
    Grade: 0n,
    MaxGrade: 0n,
    LimitBreakMaxGrade: 0n,
    SkillTargetID: '',
    fields: undefined,
    ...values,
  };
}

export interface SkillScoreMusic {
  ID: string;
  ComboAdvantageID: string;
  fields: Set<string> | undefined;
}

export function newSkillScoreMusic(values: Partial<SkillScoreMusic> = {}): SkillScoreMusic {
  return {
    ID: '',
    ComboAdvantageID: '',
    fields: undefined,
    ...values,
  };
}

export interface SkillScoreAdvantage {
  ID: string;
  ComboCount: bigint;
  AudienceAmount: bigint;
  AdvantagePermille: bigint;
  fields: Set<string> | undefined;
}

export function newSkillScoreAdvantage(values: Partial<SkillScoreAdvantage> = {}): SkillScoreAdvantage {
  return {
    ID: '',
    ComboCount: 0n,
    AudienceAmount: 0n,
    AdvantagePermille: 0n,
    fields: undefined,
    ...values,
  };
}

export interface OpeningSkillStatus {
  SkillIndex: number;
  CoolTime: bigint;
  RemainCount: bigint;
}

export function newOpeningSkillStatus(values: Partial<OpeningSkillStatus> = {}): OpeningSkillStatus {
  return {
    SkillIndex: 0,
    CoolTime: 0n,
    RemainCount: 0n,
    ...values,
  };
}

export interface OpeningStatusReason {
  CardIndex: number;
  SkillIndex: number;
}

export function newOpeningStatusReason(values: Partial<OpeningStatusReason> = {}): OpeningStatusReason {
  return {
    CardIndex: 0,
    SkillIndex: 0,
    ...values,
  };
}

export interface OpeningStatusEffect {
  StatusType: number;
  SkillEfficacyType: bigint;
  Value: bigint;
  Grade: bigint;
  RemainingCharts: number;
  MaxGrade: bigint;
  Value2: bigint;
  StatusReasons: OpeningStatusReason[];
  LimitBreakMaxGrade: bigint;
}

export function newOpeningStatusEffect(values: Partial<OpeningStatusEffect> = {}): OpeningStatusEffect {
  return {
    StatusType: 0,
    SkillEfficacyType: 0n,
    Value: 0n,
    Grade: 0n,
    RemainingCharts: 0,
    MaxGrade: 0n,
    Value2: 0n,
    StatusReasons: [],
    LimitBreakMaxGrade: 0n,
    ...values,
  };
}

export interface ProvidedInitialLiveSkill {
  SkillID: string;
  SkillLevel: bigint;
  PossessionType: number;
  Status: OpeningSkillStatus;
  LiveAbilityID: string;
  LiveAbilityLevel: bigint;
  RewrittenEfficacyIDs: string[];
}

export function newProvidedInitialLiveSkill(values: Partial<ProvidedInitialLiveSkill> = {}): ProvidedInitialLiveSkill {
  return {
    SkillID: '',
    SkillLevel: 0n,
    PossessionType: 0,
    Status: newOpeningSkillStatus(),
    LiveAbilityID: '',
    LiveAbilityLevel: 0n,
    RewrittenEfficacyIDs: [],
    ...values,
  };
}

export interface BeatScoreVector {
  Dance: bigint;
  Vocal: bigint;
  Visual: bigint;
  fields: Set<string> | undefined;
}

export function newBeatScoreVector(values: Partial<BeatScoreVector> = {}): BeatScoreVector {
  return {
    Dance: 0n,
    Vocal: 0n,
    Visual: 0n,
    fields: undefined,
    ...values,
  };
}

export interface BeatScoreCandidateInput {
  RuleVersion: string;
  Parameters: BeatScoreVector;
  QuestWeightsPermille: BeatScoreVector;
  RatePermille: bigint;
  StaticBeatBonusPermille: bigint;
  RuntimeScoreBonusPermille: bigint;
  RuntimeBeatBonusPermille: bigint;
  RuntimeAudienceDeltaPermille: bigint;
  AudienceAdvantagePermille: bigint;
  ComboAdvantagePermille: bigint;
  PriorCombo: bigint;
  CriticalBonusPermille: bigint;
  RuntimeCriticalBonusPermille: bigint;
  FlatAdd: bigint;
  fields: Set<string> | undefined;
}

export function newBeatScoreCandidateInput(values: Partial<BeatScoreCandidateInput> = {}): BeatScoreCandidateInput {
  return {
    RuleVersion: '',
    Parameters: newBeatScoreVector(),
    QuestWeightsPermille: newBeatScoreVector(),
    RatePermille: 0n,
    StaticBeatBonusPermille: 0n,
    RuntimeScoreBonusPermille: 0n,
    RuntimeBeatBonusPermille: 0n,
    RuntimeAudienceDeltaPermille: 0n,
    AudienceAdvantagePermille: 0n,
    ComboAdvantagePermille: 0n,
    PriorCombo: 0n,
    CriticalBonusPermille: 0n,
    RuntimeCriticalBonusPermille: 0n,
    FlatAdd: 0n,
    fields: undefined,
    ...values,
  };
}

export interface SoloSetting {
  StatusEffectTypeStrengthList: bigint[];
  StatusEffectTypeWeaknessDownList: bigint[];
  StatusEffectTypeWeaknessOtherList: bigint[];
  SkillEfficacyTypeWeaknessDownList: bigint[];
  SkillEfficacyTypeWeaknessOtherList: bigint[];
  LiveMinimumGuaranteedAudienceAmount: bigint;
  LiveLightFanAmountWeightPermil: bigint;
  LiveMiddleFanAmountWeightPermil: bigint;
  LiveHeavyFanAmountWeightPermil: bigint;
}

export function newSoloSetting(values: Partial<SoloSetting> = {}): SoloSetting {
  return {
    StatusEffectTypeStrengthList: [],
    StatusEffectTypeWeaknessDownList: [],
    StatusEffectTypeWeaknessOtherList: [],
    SkillEfficacyTypeWeaknessDownList: [],
    SkillEfficacyTypeWeaknessOtherList: [],
    LiveMinimumGuaranteedAudienceAmount: 0n,
    LiveLightFanAmountWeightPermil: 0n,
    LiveMiddleFanAmountWeightPermil: 0n,
    LiveHeavyFanAmountWeightPermil: 0n,
    ...values,
  };
}

export interface SoloQuest {
  ID: string;
  MusicID: string;
  MusicChartPatternID: string;
  MoodType: bigint;
  Position1AttributeType: bigint;
  Position2AttributeType: bigint;
  Position3AttributeType: bigint;
  Position4AttributeType: bigint;
  Position5AttributeType: bigint;
  BeatDanceWeightPermil: bigint;
  BeatVocalWeightPermil: bigint;
  BeatVisualWeightPermil: bigint;
  ActiveSkillWeightPermil: bigint;
  SpecialSkillWeightPermil: bigint;
  SkillStaminaWeightPermil: bigint;
  StaminaRecoveryWeightPermil: bigint;
  MaxCapacity: bigint;
  ClearScore: bigint;
  AudienceAdvantageID: string;
  CharacterAdvantageID: string;
  MentalThreshold: bigint;
  QuestPressureID: string;
  LiveBonusGroupID: string;
}

export function newSoloQuest(values: Partial<SoloQuest> = {}): SoloQuest {
  return {
    ID: '',
    MusicID: '',
    MusicChartPatternID: '',
    MoodType: 0n,
    Position1AttributeType: 0n,
    Position2AttributeType: 0n,
    Position3AttributeType: 0n,
    Position4AttributeType: 0n,
    Position5AttributeType: 0n,
    BeatDanceWeightPermil: 0n,
    BeatVocalWeightPermil: 0n,
    BeatVisualWeightPermil: 0n,
    ActiveSkillWeightPermil: 0n,
    SpecialSkillWeightPermil: 0n,
    SkillStaminaWeightPermil: 0n,
    StaminaRecoveryWeightPermil: 0n,
    MaxCapacity: 0n,
    ClearScore: 0n,
    AudienceAdvantageID: '',
    CharacterAdvantageID: '',
    MentalThreshold: 0n,
    QuestPressureID: '',
    LiveBonusGroupID: '',
    ...values,
  };
}

export interface LiveBonusGroupRow {
  GroupID: string;
  LiveBonusIDs: string[];
}

export function newLiveBonusGroupRow(values: Partial<LiveBonusGroupRow> = {}): LiveBonusGroupRow {
  return {
    GroupID: '',
    LiveBonusIDs: [],
    ...values,
  };
}

export interface LiveBonusRow {
  ID: string;
  LiveAbilityID: string;
  LiveAbilityLevel: bigint;
}

export function newLiveBonusRow(values: Partial<LiveBonusRow> = {}): LiveBonusRow {
  return {
    ID: '',
    LiveAbilityID: '',
    LiveAbilityLevel: 0n,
    ...values,
  };
}

export interface LiveAbilityLevelRow {
  Level: bigint;
  SkillID: string;
  Value: bigint;
  Type: bigint;
}

export function newLiveAbilityLevelRow(values: Partial<LiveAbilityLevelRow> = {}): LiveAbilityLevelRow {
  return {
    Level: 0n,
    SkillID: '',
    Value: 0n,
    Type: 0n,
    ...values,
  };
}

export interface LiveAbilityRow {
  ID: string;
  Levels: LiveAbilityLevelRow[];
}

export function newLiveAbilityRow(values: Partial<LiveAbilityRow> = {}): LiveAbilityRow {
  return {
    ID: '',
    Levels: [],
    ...values,
  };
}

export interface QuestCharacterAdvantageRow {
  ID: string;
  CharacterGroupID: string;
  CharacterIDs: string[];
  AdvantagePermil: bigint;
}

export function newQuestCharacterAdvantageRow(values: Partial<QuestCharacterAdvantageRow> = {}): QuestCharacterAdvantageRow {
  return {
    ID: '',
    CharacterGroupID: '',
    CharacterIDs: [],
    AdvantagePermil: 0n,
    ...values,
  };
}

export interface SoloMasterTables {
  Setting: SoloSetting;
  Quests: Map<string, SoloQuest>;
  QuestPressures: Map<string, bigint>;
  CharacterAdv: Map<string, QuestCharacterAdvantageRow>;
  Musics: Map<string, SkillScoreMusic>;
  MusicCharts: Map<string, TransitionMusicChart[]>;
  ComboAdvantages: SkillScoreAdvantage[];
  AudienceAdv: SkillScoreAdvantage[];
  Skills: Map<string, TransitionSkill>;
  Efficacies: Map<string, OpeningEfficacy>;
  Targets: Map<string, OpeningTarget>;
  Triggers: Map<string, PlainSkillDetailTrigger>;
  Characters: Map<string, bigint>;
  CharacterGroups: Map<string, Map<string, boolean>>;
  LiveBonusGroups: Map<string, string[]>;
  LiveBonuses: Map<string, LiveBonusRow>;
  LiveAbilities: Map<string, LiveAbilityRow>;
  StrengthSt: Map<number, boolean>;
  WeaknessDownSt: Map<number, boolean>;
  WeaknessOtherSt: Map<number, boolean>;
  WeaknessSt: Map<number, boolean>;
  WeaknessEff: Map<number, boolean>;
  MusicBeatRateOverrides: Map<string, bigint>;
  MusicBeatRateUnverified: Map<string, string>;
  QuestCriticalThresholds: Map<string, bigint>;
}

export function newSoloMasterTables(values: Partial<SoloMasterTables> = {}): SoloMasterTables {
  return {
    Setting: newSoloSetting(),
    Quests: new Map(),
    QuestPressures: new Map(),
    CharacterAdv: new Map(),
    Musics: new Map(),
    MusicCharts: new Map(),
    ComboAdvantages: [],
    AudienceAdv: [],
    Skills: new Map(),
    Efficacies: new Map(),
    Targets: new Map(),
    Triggers: new Map(),
    Characters: new Map(),
    CharacterGroups: new Map(),
    LiveBonusGroups: new Map(),
    LiveBonuses: new Map(),
    LiveAbilities: new Map(),
    StrengthSt: new Map(),
    WeaknessDownSt: new Map(),
    WeaknessOtherSt: new Map(),
    WeaknessSt: new Map(),
    WeaknessEff: new Map(),
    MusicBeatRateOverrides: new Map(),
    MusicBeatRateUnverified: new Map(),
    QuestCriticalThresholds: new Map(),
    ...values,
  };
}

export interface SoloStatusMechanism {
  statusType: number;
  unit1: bigint;
  defaultMax: bigint;
  defaultLimitBreak: bigint;
  ampTarget: number;
  capTarget: number;
}

export function newSoloStatusMechanism(values: Partial<SoloStatusMechanism> = {}): SoloStatusMechanism {
  return {
    statusType: 0,
    unit1: 0n,
    defaultMax: 0n,
    defaultLimitBreak: 0n,
    ampTarget: 0,
    capTarget: 0,
    ...values,
  };
}

export interface SoloParsedEfficacy {
  efficacy: OpeningEfficacy;
  category: number;
  target: OpeningTarget;
  hasTarget: boolean;
  ratePermille: bigint;
  altRatePermille: bigint;
  altTriggerID: string;
  amount: bigint;
  duration: number;
  mech: SoloStatusMechanism;
  fromStatus: number;
  toStatus: number;
  statusToken: string;
  charGroupToken: string;
}

export function newSoloParsedEfficacy(values: Partial<SoloParsedEfficacy> = {}): SoloParsedEfficacy {
  return {
    efficacy: newOpeningEfficacy(),
    category: 0,
    target: newOpeningTarget(),
    hasTarget: false,
    ratePermille: 0n,
    altRatePermille: 0n,
    altTriggerID: '',
    amount: 0n,
    duration: 0,
    mech: newSoloStatusMechanism(),
    fromStatus: 0,
    toStatus: 0,
    statusToken: '',
    charGroupToken: '',
    ...values,
  };
}

export interface SoloTriggerContext {
  Phase: string;
  ChartIndex: number;
  ChartType: bigint;
  ActorSlot: number;
  ActorTeam: number;
  MainActorSlot: number;
  MainCategory: bigint;
  MainCritical: boolean;
  TeamCritical: boolean[];
  TeamRecovered: boolean[];
  RecoveredSlots: number[][];
  AnyCriticalOnChart: boolean;
  AnyRecoveredOnChart: boolean;
  DeckCharacterIDs: string[];
  DeckCharacterRoles: bigint[];
  DeckInnateAttrs: number[];
  Lanes: bigint[];
  FanEngagePermille: bigint[];
  MoodType: bigint;
  MusicID: string;
  TriggeredSlots: number[];
}

export function newSoloTriggerContext(values: Partial<SoloTriggerContext> = {}): SoloTriggerContext {
  return {
    Phase: '',
    ChartIndex: 0,
    ChartType: 0n,
    ActorSlot: 0,
    ActorTeam: 0,
    MainActorSlot: 0,
    MainCategory: 0n,
    MainCritical: false,
    TeamCritical: Array.from({ length: 2 }, () => false),
    TeamRecovered: Array.from({ length: 2 }, () => false),
    RecoveredSlots: Array.from({ length: 2 }, () => []),
    AnyCriticalOnChart: false,
    AnyRecoveredOnChart: false,
    DeckCharacterIDs: [],
    DeckCharacterRoles: [],
    DeckInnateAttrs: [],
    Lanes: Array.from({ length: 5 }, () => 0n),
    FanEngagePermille: Array.from({ length: 2 }, () => 0n),
    MoodType: 0n,
    MusicID: '',
    TriggeredSlots: [],
    ...values,
  };
}

export interface SoloSkillDecision {
  Fired: boolean | undefined;
  Critical: boolean | undefined;
  DrawPermil: bigint;
  DetailDrawPermils: Map<number, bigint>;
  hasDrawPermil: boolean;
}

export function newSoloSkillDecision(values: Partial<SoloSkillDecision> = {}): SoloSkillDecision {
  return {
    Fired: undefined,
    Critical: undefined,
    DrawPermil: 0n,
    DetailDrawPermils: new Map(),
    hasDrawPermil: false,
    ...values,
  };
}

export interface SoloBeatDecision {
  CardIndex: number;
  Critical: boolean;
  DrawPermil: bigint;
  hasDrawPermil: boolean;
}

export function newSoloBeatDecision(values: Partial<SoloBeatDecision> = {}): SoloBeatDecision {
  return {
    CardIndex: 0,
    Critical: false,
    DrawPermil: 0n,
    hasDrawPermil: false,
    ...values,
  };
}

export interface SoloPassiveDecision {
  CardIndex: number;
  SkillIndex: number;
  Phase: string;
  Activated: boolean | undefined;
  Critical: boolean | undefined;
  DrawPermil: bigint;
  ImplicitDrawPermil: bigint;
  DetailDrawPermils: Map<number, bigint>;
  hasDrawPermil: boolean;
  hasImplicitDraw: boolean;
}

export function newSoloPassiveDecision(values: Partial<SoloPassiveDecision> = {}): SoloPassiveDecision {
  return {
    CardIndex: 0,
    SkillIndex: 0,
    Phase: '',
    Activated: undefined,
    Critical: undefined,
    DrawPermil: 0n,
    ImplicitDrawPermil: 0n,
    DetailDrawPermils: new Map(),
    hasDrawPermil: false,
    hasImplicitDraw: false,
    ...values,
  };
}

export interface SoloChartDecision {
  ChartNumber: bigint;
  Main: SoloSkillDecision | undefined;
  Beats: SoloBeatDecision[];
  Passives: SoloPassiveDecision[];
}

export function newSoloChartDecision(values: Partial<SoloChartDecision> = {}): SoloChartDecision {
  return {
    ChartNumber: 0n,
    Main: undefined,
    Beats: [],
    Passives: [],
    ...values,
  };
}

export interface SoloCardInput {
  CardIndex: number;
  CardID: string;
  CharacterID: string;
  RoleType: bigint;
  InnateAttribute: number;
  Vocal: bigint;
  Dance: bigint;
  Visual: bigint;
  Stamina: bigint;
  MaxStamina: bigint;
  Mental: bigint;
  Technique: bigint;
  StaticBeatBonus: bigint;
  StaticABonus: bigint;
  StaticSPBonus: bigint;
  StaticPassiveBonus: bigint;
  StaticCritBonus: bigint;
  StaticFlatBeatAdd: bigint;
  StaticFlatAAdd: bigint;
  StaticFlatSPAdd: bigint;
  StaticFlatPassive: bigint;
  SkillCoolTimeReduction: bigint[];
  LightFans: bigint;
  MiddleFans: bigint;
  HeavyFans: bigint;
  ScoreAudienceCandidate?: bigint;
  StrengthModifiers: StrengthEffectModifier[];
  Skills: ProvidedInitialLiveSkill[];
}

export function newSoloCardInput(values: Partial<SoloCardInput> = {}): SoloCardInput {
  return {
    CardIndex: 0,
    CardID: '',
    CharacterID: '',
    RoleType: 0n,
    InnateAttribute: 0,
    Vocal: 0n,
    Dance: 0n,
    Visual: 0n,
    Stamina: 0n,
    MaxStamina: 0n,
    Mental: 0n,
    Technique: 0n,
    StaticBeatBonus: 0n,
    StaticABonus: 0n,
    StaticSPBonus: 0n,
    StaticPassiveBonus: 0n,
    StaticCritBonus: 0n,
    StaticFlatBeatAdd: 0n,
    StaticFlatAAdd: 0n,
    StaticFlatSPAdd: 0n,
    StaticFlatPassive: 0n,
    SkillCoolTimeReduction: Array.from({ length: 3 }, () => 0n),
    LightFans: 0n,
    MiddleFans: 0n,
    HeavyFans: 0n,
    StrengthModifiers: [],
    Skills: [],
    ...values,
  };
}

export interface StrengthEffectModifier {
  EffectType: bigint;
  StatusEffectType: number;
  Value: bigint;
}

export function newStrengthEffectModifier(values: Partial<StrengthEffectModifier> = {}): StrengthEffectModifier {
  return {
    EffectType: 0n,
    StatusEffectType: 0,
    Value: 0n,
    ...values,
  };
}

export interface SoloLiveInput {
  QuestID: string;
  LiveType: bigint;
  MoodType: bigint;
  TotalAudience: bigint;
  BeatRatePermille: bigint;
  CriticalThreshold: bigint;
  FanEngagePermil: bigint;
  RNGSeed: bigint;
  Cards: SoloCardInput[];
  CardAudiences: bigint[];
  HasCardAudiences: boolean;
  CardCandidates: bigint[];
  LiveBonusSkills: ProvidedInitialLiveSkill[];
  Decisions: Map<bigint, SoloChartDecision>;
  IncludeDrawSpectrum: boolean;
}

export function newSoloLiveInput(values: Partial<SoloLiveInput> = {}): SoloLiveInput {
  return {
    QuestID: '',
    LiveType: 0n,
    MoodType: 0n,
    TotalAudience: 0n,
    BeatRatePermille: 0n,
    CriticalThreshold: 0n,
    FanEngagePermil: 0n,
    RNGSeed: 0n,
    Cards: Array.from({ length: 5 }, () => newSoloCardInput()),
    CardAudiences: Array.from({ length: 5 }, () => 0n),
    HasCardAudiences: false,
    CardCandidates: Array.from({ length: 5 }, () => 0n),
    LiveBonusSkills: [],
    Decisions: new Map(),
    IncludeDrawSpectrum: false,
    ...values,
  };
}

export interface SoloBeatResult {
  CardIndex: number;
  Critical: boolean;
  Score: bigint;
  DrawPermil: bigint;
  DrawScores: bigint[];
}

export function newSoloBeatResult(values: Partial<SoloBeatResult> = {}): SoloBeatResult {
  return {
    CardIndex: 0,
    Critical: false,
    Score: 0n,
    DrawPermil: 0n,
    DrawScores: [],
    ...values,
  };
}

export interface DrawBaseScale {
  TargetCardIndex: number;
  TargetBaseScore: bigint;
  ScaleNumerator: string;
  ScaleDenomPow: number;
  FlatAdd: bigint;
}

export function newDrawBaseScale(values: Partial<DrawBaseScale> = {}): DrawBaseScale {
  return {
    TargetCardIndex: 0,
    TargetBaseScore: 0n,
    ScaleNumerator: '',
    ScaleDenomPow: 0,
    FlatAdd: 0n,
    ...values,
  };
}

export interface SoloDetailTargetInfo {
  TargetCardIndex: number;
  Value: bigint;
}

export function newSoloDetailTargetInfo(values: Partial<SoloDetailTargetInfo> = {}): SoloDetailTargetInfo {
  return {
    TargetCardIndex: 0,
    Value: 0n,
    ...values,
  };
}

export interface SoloDetailResult {
  EffectiveChartCount: number;
  TargetCardInfos: SoloDetailTargetInfo[];
  EfficacyIndex: number;
  EfficacyType: bigint;
  StatusType: number;
  TargetSlots: number[];
  Score: bigint;
  Value: bigint;
  DrawPermil: bigint;
  DrawGroup: string;
  DrawScores: bigint[];
  DrawBaseScale: DrawBaseScale | undefined;
}

export function newSoloDetailResult(values: Partial<SoloDetailResult> = {}): SoloDetailResult {
  return {
    EffectiveChartCount: 0,
    TargetCardInfos: [],
    EfficacyIndex: 0,
    EfficacyType: 0n,
    StatusType: 0,
    TargetSlots: [],
    Score: 0n,
    Value: 0n,
    DrawPermil: 0n,
    DrawGroup: '',
    DrawScores: [],
    DrawBaseScale: undefined,
    ...values,
  };
}

export interface SoloSkillResult {
  Phase: string;
  BeforeBeatCardIndex: number;
  CardIndex: number;
  SkillIndex: number;
  SkillID: string;
  Activated: boolean;
  Critical: boolean;
  IsComboBreak: boolean;
  StaminaFee: bigint;
  Score: bigint;
  ImplicitScore: bigint;
  ImplicitDrawPermil: bigint;
  ImplicitDrawGroup: string;
  ImplicitDrawScores: bigint[];
  UserCombos: bigint[];
  UserScores: bigint[];
  Cards: SoloCardSnapshot[];
  Details: SoloDetailResult[];
}

export function newSoloSkillResult(values: Partial<SoloSkillResult> = {}): SoloSkillResult {
  return {
    Phase: '',
    BeforeBeatCardIndex: 0,
    CardIndex: 0,
    SkillIndex: 0,
    SkillID: '',
    Activated: false,
    Critical: false,
    IsComboBreak: false,
    StaminaFee: 0n,
    Score: 0n,
    ImplicitScore: 0n,
    ImplicitDrawPermil: 0n,
    ImplicitDrawGroup: '',
    ImplicitDrawScores: [],
    UserCombos: Array.from({ length: 2 }, () => 0n),
    UserScores: Array.from({ length: 2 }, () => 0n),
    Cards: [],
    Details: [],
    ...values,
  };
}

export interface SoloCardSnapshot {
  CardIndex: number;
  Vocal: bigint;
  Dance: bigint;
  Visual: bigint;
  Stamina: bigint;
  SkillStatuses: OpeningSkillStatus[];
  Effects: OpeningStatusEffect[];
}

export function newSoloCardSnapshot(values: Partial<SoloCardSnapshot> = {}): SoloCardSnapshot {
  return {
    CardIndex: 0,
    Vocal: 0n,
    Dance: 0n,
    Visual: 0n,
    Stamina: 0n,
    SkillStatuses: [],
    Effects: [],
    ...values,
  };
}

export interface SoloChartResult {
  ChartNumber: bigint;
  ChartType: bigint;
  AttributeType: bigint;
  Position: bigint;
  Combo: bigint;
  TotalScore: bigint;
  Beats: SoloBeatResult[];
  MainSkill: SoloSkillResult | undefined;
  MainComboBreak: boolean;
  MainStaminaFee: bigint;
  MainUserCombos: bigint[];
  MainUserScores: bigint[];
  MainCards: SoloCardSnapshot[];
  Failures: BattleSkillFailure[];
  Passives: SoloSkillResult[];
  Cards: SoloCardSnapshot[];
}

export function newSoloChartResult(values: Partial<SoloChartResult> = {}): SoloChartResult {
  return {
    ChartNumber: 0n,
    ChartType: 0n,
    AttributeType: 0n,
    Position: 0n,
    Combo: 0n,
    TotalScore: 0n,
    Beats: [],
    MainSkill: undefined,
    MainComboBreak: false,
    MainStaminaFee: 0n,
    MainUserCombos: Array.from({ length: 2 }, () => 0n),
    MainUserScores: Array.from({ length: 2 }, () => 0n),
    MainCards: [],
    Failures: [],
    Passives: [],
    Cards: Array.from({ length: 5 }, () => newSoloCardSnapshot()),
    ...values,
  };
}

export interface SoloLiveResult {
  QuestID: string;
  TotalAudience: bigint;
  BeatRatePermille: bigint;
  ClearScore: bigint;
  Cleared: boolean;
  TotalScore: bigint;
  CardScores: bigint[];
  OpeningCards: SoloCardSnapshot[];
  Charts: SoloChartResult[];
}

export function newSoloLiveResult(values: Partial<SoloLiveResult> = {}): SoloLiveResult {
  return {
    QuestID: '',
    TotalAudience: 0n,
    BeatRatePermille: 0n,
    ClearScore: 0n,
    Cleared: false,
    TotalScore: 0n,
    CardScores: Array.from({ length: 5 }, () => 0n),
    OpeningCards: Array.from({ length: 5 }, () => newSoloCardSnapshot()),
    Charts: [],
    ...values,
  };
}

export interface SoloContribution {
  effect: OpeningStatusEffect;
  unit1: bigint;
  sourceCard: number;
  sourceSkill: number;
  mech: SoloStatusMechanism;
  heldCategory: number;
  capDelta: bigint;
}

export function newSoloContribution(values: Partial<SoloContribution> = {}): SoloContribution {
  return {
    effect: newOpeningStatusEffect(),
    unit1: 0n,
    sourceCard: 0,
    sourceSkill: 0,
    mech: newSoloStatusMechanism(),
    heldCategory: 0,
    capDelta: 0n,
    ...values,
  };
}

export interface SoloSkillRuntime {
  input: ProvidedInitialLiveSkill;
  skill: TransitionSkill;
  level: TransitionSkillLevel;
  status: OpeningSkillStatus;
  parsed: SoloParsedEfficacy[];
}

export function newSoloSkillRuntime(values: Partial<SoloSkillRuntime> = {}): SoloSkillRuntime {
  return {
    input: newProvidedInitialLiveSkill(),
    skill: newTransitionSkill(),
    level: newTransitionSkillLevel(),
    status: newOpeningSkillStatus(),
    parsed: [],
    ...values,
  };
}

export interface BattleChartDecision {
  SoloChartDecision: SoloChartDecision;
  ClashWinnerCardIndex: number | undefined;
  ClashFirstCardIndex: number | undefined;
}

export function newBattleChartDecision(values: Partial<BattleChartDecision> = {}): BattleChartDecision {
  return {
    SoloChartDecision: newSoloChartDecision(),
    ClashWinnerCardIndex: undefined,
    ClashFirstCardIndex: undefined,
    ...values,
  };
}

export interface BattleSkillFailure {
  CardIndex: number;
  Type: number;
  EachFailureTypes: number[];
}

export function newBattleSkillFailure(values: Partial<BattleSkillFailure> = {}): BattleSkillFailure {
  return {
    CardIndex: 0,
    Type: 0,
    EachFailureTypes: [],
    ...values,
  };
}

export interface BattleLiveInput {
  QuestID: string;
  Quest: SoloQuest | undefined;
  MoodType: bigint;
  FanEngagePermil: bigint[];
  TotalAudience: bigint;
  BeatRatePermille: bigint;
  CriticalThreshold: bigint;
  RNGSeed: bigint;
  Cards: SoloCardInput[];
  CardAudiences: bigint[];
  HasCardAudiences: boolean;
  CardCandidates: bigint[];
  LiveBonusSkills: ProvidedInitialLiveSkill[][];
  Decisions: Map<bigint, BattleChartDecision>;
  IncludeDrawSpectrum: boolean;
}

export function newBattleLiveInput(values: Partial<BattleLiveInput> = {}): BattleLiveInput {
  return {
    QuestID: '',
    Quest: undefined,
    MoodType: 0n,
    FanEngagePermil: Array.from({ length: 2 }, () => 0n),
    TotalAudience: 0n,
    BeatRatePermille: 0n,
    CriticalThreshold: 0n,
    RNGSeed: 0n,
    Cards: Array.from({ length: 10 }, () => newSoloCardInput()),
    CardAudiences: Array.from({ length: 10 }, () => 0n),
    HasCardAudiences: false,
    CardCandidates: Array.from({ length: 10 }, () => 0n),
    LiveBonusSkills: Array.from({ length: 2 }, () => []),
    Decisions: new Map(),
    IncludeDrawSpectrum: false,
    ...values,
  };
}

export interface BattleChartResult {
  ChartNumber: bigint;
  ChartType: bigint;
  AttributeType: bigint;
  Position: bigint;
  Combos: bigint[];
  UserScores: bigint[];
  Beats: SoloBeatResult[];
  MainSkill: SoloSkillResult | undefined;
  MainComboBreak: boolean;
  MainStaminaFee: bigint;
  MainUserCombos: bigint[];
  MainUserScores: bigint[];
  MainCards: SoloCardSnapshot[];
  Failures: BattleSkillFailure[];
  Passives: SoloSkillResult[];
  Cards: SoloCardSnapshot[];
}

export function newBattleChartResult(values: Partial<BattleChartResult> = {}): BattleChartResult {
  return {
    ChartNumber: 0n,
    ChartType: 0n,
    AttributeType: 0n,
    Position: 0n,
    Combos: Array.from({ length: 2 }, () => 0n),
    UserScores: Array.from({ length: 2 }, () => 0n),
    Beats: [],
    MainSkill: undefined,
    MainComboBreak: false,
    MainStaminaFee: 0n,
    MainUserCombos: Array.from({ length: 2 }, () => 0n),
    MainUserScores: Array.from({ length: 2 }, () => 0n),
    MainCards: [],
    Failures: [],
    Passives: [],
    Cards: Array.from({ length: 10 }, () => newSoloCardSnapshot()),
    ...values,
  };
}

export interface BattleLiveResult {
  QuestID: string;
  TotalAudience: bigint;
  BeatRatePermille: bigint;
  Cleared: boolean;
  UserScores: bigint[];
  CardScores: bigint[];
  OpeningCards: SoloCardSnapshot[];
  Charts: BattleChartResult[];
}

export function newBattleLiveResult(values: Partial<BattleLiveResult> = {}): BattleLiveResult {
  return {
    QuestID: '',
    TotalAudience: 0n,
    BeatRatePermille: 0n,
    Cleared: false,
    UserScores: Array.from({ length: 2 }, () => 0n),
    CardScores: Array.from({ length: 10 }, () => 0n),
    OpeningCards: Array.from({ length: 10 }, () => newSoloCardSnapshot()),
    Charts: [],
    ...values,
  };
}

export interface ClientSkillRateEstimate {
  RuleVersion: string;
  Scope: string;
  OccupationRate: number;
  SkillSuccessRate: number;
  ServerEquivalenceVerified: boolean;
}

export function newClientSkillRateEstimate(values: Partial<ClientSkillRateEstimate> = {}): ClientSkillRateEstimate {
  return {
    RuleVersion: '',
    Scope: '',
    OccupationRate: 0,
    SkillSuccessRate: 0,
    ServerEquivalenceVerified: false,
    ...values,
  };
}
