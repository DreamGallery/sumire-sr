import { accessoryFitsCharacter, photoFitsCharacter } from '../equipment.ts';
import {
  newBonusContribution, newDeckAttributes, newDeckCardAttributes, newNonParameterEffect, newParameterValues, newScoreBonusValues,
  type AccountSnapshot, type BonusContribution, type BuildOptions, type DeckAttributes, type DeckPosition, type MasterTables,
  type NonParameterEffect, type ParameterValues, type PhotoAbility, type ScoreBonusValues, type UserCard, type UserPhoto, type UserStaff,
} from './records.ts';
import { CompanyBonusResolver } from './company.ts';
import {
  addBonus, checkedID, deckPositions, indexMaster, indexRows, nonnegative, parameterKeys, parameterName,
  parameterNames, requireFields, type AttributeMaster,
} from './attributeMaster.ts';
import { decodeRecord, parseExactJSON } from './wire.ts';
import { invalid, unsupported } from './masterErrors.ts';
import { computeCardParameter, computeDeckParameter } from './parameters.ts';

export { buildAudienceCandidates } from './audience.ts';
export { computeAudienceCandidate, computeCardParameter, computeDeckParameter } from './parameters.ts';

/** Validate the raw pre-Live User.Get envelope before calculating attributes. */
export function decodeAccountSnapshot(input: unknown): AccountSnapshot {
  const raw = typeof input === 'string' ? parseExactJSON(input) : input;
  const account = decodeRecord<AccountSnapshot>('AccountSnapshot', raw);
  requireFields(account.fields, 'cards', 'deckPositions', 'characters', 'staffs', 'photos');
  return account;
}

export function decodeMasterTables(input: unknown): MasterTables {
  const raw = typeof input === 'string' ? parseExactJSON(input) : input;
  return decodeRecord<MasterTables>('MasterTables', raw);
}

function cardParameters(card: UserCard, index: AttributeMaster, base: boolean): ParameterValues {
  const observed = base ? [card.BaseDance, card.BaseVocal, card.BaseVisual, card.BaseStamina] : parameterKeys.map((k) => card[k]);
  const level = base ? card.BaseLevel : card.Level;
  requireFields(card.fields, 'cardId', 'rarity', ...(base ?
    ['baseLevel', 'baseDance', 'baseVocal', 'baseVisual', 'baseStamina'] : ['level', ...parameterNames]));
  nonnegative('UserCard', level, card.Rarity);
  const definition = index.card(card.CardID);
  requireFields(definition.fields, 'cardParameterId', 'danceRatioPermil', 'vocalRatioPermil', 'visualRatioPermil', 'staminaRatioPermil');
  requireFields(index.master.fields, 'CardParameter', 'CardRarity');
  const parameter = index.parameters.get(definition.CardParameterID + ':' + level);
  if (!parameter) throw invalid('CardParameter', 'missing definition');
  const rarity = index.rarities.get(card.Rarity);
  if (!rarity) throw invalid('CardRarity', 'missing definition');
  requireFields(parameter.fields, 'value', 'staminaValue');
  requireFields(rarity.fields, 'parameterBonusPermil');
  const ratios = [definition.DanceRatioPermille, definition.VocalRatioPermille, definition.VisualRatioPermille, definition.StaminaRatioPermille];
  const values = ratios.map((ratio, i) => computeCardParameter(i === 3 ? parameter.StaminaValue : parameter.Value, ratio, rarity.ParameterBonusPermille));
  const setting = index.setting();
  requireFields(setting.fields, 'cardDefaultMental', 'cardDefaultTechnique');
  nonnegative('Setting', setting.CardDefaultMental, setting.CardDefaultTechnique);
  values.push(setting.CardDefaultMental, setting.CardDefaultTechnique);
  observed.forEach((value, i) => {
    if (value !== values[i]) throw invalid('UserCard ' + parameterNames[i], 'observed value disagrees with P001');
  });
  const result = newParameterValues();
  parameterKeys.forEach((key, i) => { result[key] = values[i]; });
  return result;
}

export function buildCardParameters(card: UserCard, master: MasterTables, base: boolean): ParameterValues {
  return cardParameters(card, indexMaster(master), base);
}

function effectBonus(
  kind: string, id: string, type: bigint, value: bigint, cardID: string, position?: bigint,
): BonusContribution {
  if (type < 1n || type > 12n) throw unsupported('parameter effect', 'unsupported type');
  nonnegative('effect value', value);
  return newBonusContribution({
    SourceKind: kind, SourceID: id, Parameter: parameterNames[Number((type - 1n) / 2n)],
    SourceCardID: cardID, SourcePosition: position,
    Flat: type % 2n === 1n ? value : 0n, Permille: type % 2n === 0n ? value : 0n,
  });
}

function globalYell(cards: UserCard[], index: AttributeMaster): [BonusContribution[], NonParameterEffect[]] {
  const bonuses: BonusContribution[] = [], effects: NonParameterEffect[] = [];
  for (const card of cards) {
    requireFields(card.fields, 'cardId', 'liveAbilityId');
    const definition = index.card(card.CardID);
    if (!card.LiveAbilityID) continue;
    requireFields(definition.fields, 'liveAbilityId');
    if (definition.LiveAbilityID !== card.LiveAbilityID) throw unsupported('global Yell', 'owned ability differs from Card definition');
    requireFields(card.fields, 'liveAbilityLevel');
    requireFields(index.master.fields, 'LiveAbility');
    const ability = index.abilities.get(card.LiveAbilityID);
    if (!ability) throw invalid('LiveAbility', 'missing owned ability definition');
    requireFields(ability.fields, 'levels');
    const levels = ability.Levels.filter((row) => {
      requireFields(row.fields, 'level');
      return row.Level === card.LiveAbilityLevel;
    });
    if (levels.length !== 1 || card.LiveAbilityLevel < 1n) throw invalid('LiveAbility', 'missing or duplicate owned ability level');
    const level = levels[0];
    requireFields(level.fields, 'type', 'value');
    nonnegative('LiveAbility', level.Type, level.Value);
    if (level.Type >= 1n && level.Type <= 12n) {
      bonuses.push(effectBonus('global_yell', card.LiveAbilityID, level.Type, level.Value, card.CardID));
    } else if (level.Type >= 13n && level.Type <= 24n) {
      requireFields(level.fields, 'skillId', 'moodType');
      effects.push(newNonParameterEffect({
        SourceKind: 'global_yell', SourceID: card.LiveAbilityID, EffectType: level.Type, Value: level.Value,
        SourceCardID: card.CardID, TargetPositions: [1n, 2n, 3n, 4n, 5n], SkillID: level.SkillID,
        MoodType: level.MoodType, ConditionSatisfied: true,
      }));
    } else throw unsupported('global Yell', 'unsupported attribute-affecting or unknown effect');
  }
  return [bonuses, effects];
}

function staffBonuses(staffs: UserStaff[], index: AttributeMaster): BonusContribution[] {
  return staffs.map((staff) => {
    requireFields(staff.fields, 'parameterType', 'level');
    requireFields(index.master.fields, 'StaffLevel');
    const id = staff.ParameterType + ':' + staff.Level;
    const row = index.staffs.get(id);
    if (!row) throw invalid('StaffLevel', 'missing definition');
    requireFields(row.fields, 'advantage');
    nonnegative('staff advantage', row.Advantage);
    return newBonusContribution({ SourceKind: 'staff', SourceID: id, Parameter: parameterName(staff.ParameterType), Flat: row.Advantage });
  });
}

function accessoryBonuses(position: DeckPosition, index: AttributeMaster): BonusContribution[] {
  requireFields(position.fields, 'part1AccessoryId', 'part2AccessoryId');
  const result: BonusContribution[] = [];
  for (const id of [position.Part1AccessoryID, position.Part2AccessoryID]) {
    if (!id) continue;
    requireFields(index.master.fields, 'Accessory');
    const row = index.accessories.get(id);
    if (!row) throw invalid('Accessory', 'missing definition');
    requireFields(row.fields, 'characterId', 'characterGroupId', 'param1Type', 'param1Value', 'param1Permil', 'param2Type', 'param2Value', 'param2Permil');
    if (row.CharacterGroupID) throw unsupported('Accessory', 'character-group-restricted accessories are not implemented');
    if (row.CharacterID) {
      const card = index.card(position.CardID);
      requireFields(card.fields, 'characterId');
      if (!accessoryFitsCharacter(card.CharacterID, row.CharacterID)) throw invalid('Accessory', 'character-restricted accessory equipped on mismatched character');
    }
    const params = [[row.Param1Type, row.Param1Permille, row.Param1Value], [row.Param2Type, row.Param2Permille, row.Param2Value]];
    for (const [type, permille, flat] of params) {
      nonnegative('Accessory', type, permille, flat);
      if (!type) {
        if (permille || flat) throw invalid('Accessory', 'unknown parameter has a nonzero bonus');
        continue;
      }
      result.push(newBonusContribution({
        SourceKind: 'accessory', SourceID: id, Parameter: parameterName(type), Permille: permille,
        Flat: flat, SourceCardID: position.CardID, SourcePosition: position.Position,
      }));
    }
  }
  return result;
}

function photoTargets(definition: PhotoAbility, pos: bigint, index: AttributeMaster): bigint[] {
  if (!definition.AbilityTargetID) return [pos];
  requireFields(index.master.fields, 'PhotoAbilityTarget');
  const target = index.photoTargets.get(definition.AbilityTargetID);
  if (!target) throw invalid('PhotoAbilityTarget', 'missing definition');
  requireFields(target.fields, 'type');
  switch (target.Type) {
    case 1n: return [pos];
    case 2n: return [1n, 2n, 3n, 4n, 5n];
    case 3n: return [1n];
    case 4n: return [[2n, 3n], [1n, 4n], [1n, 5n], [2n], [3n]][Number(pos - 1n)];
    default: throw unsupported('PhotoAbilityTarget', 'unsupported target type');
  }
}

function photoCondition(row: PhotoAbility, cardType: bigint, liveType: bigint): boolean {
  if (row.ConditionCardType < 0n || row.ConditionCardType > 3n || row.ConditionLiveType < 0n || row.ConditionLiveType > 2n) {
    throw unsupported('PhotoAbility', 'unsupported condition type');
  }
  if (row.ConditionCardType && row.ConditionCardType !== cardType) return false;
  if (row.ConditionLiveType && !liveType) throw unsupported('PhotoAbility', 'condition requires an explicit Live type');
  return !row.ConditionLiveType || row.ConditionLiveType === liveType;
}

function photoBonuses(
  positions: DeckPosition[], cards: Map<string, UserCard>, photos: Map<string, UserPhoto>, index: AttributeMaster, liveType: bigint,
): [Map<bigint, BonusContribution[]>, NonParameterEffect[]] {
  const bonuses = new Map<bigint, BonusContribution[]>();
  const other: NonParameterEffect[] = [];
  for (const p of positions) {
    const card = cards.get(p.CardID)!;
    requireFields(card.fields, 'photoEquipableCount');
    nonnegative('photoEquipableCount', card.PhotoEquipableCount);
    requireFields(p.fields, 'photoIds');
    const cardDefinition = index.card(p.CardID);
    requireFields(cardDefinition.fields, 'characterId', 'type');
    for (const id of p.PhotoIDs.slice(0, Number(card.PhotoEquipableCount))) {
      if (!id) continue;
      const photo = photos.get(id);
      if (!photo) throw invalid('UserPhoto', 'equipped photo is missing');
      if (!photoFitsCharacter(cardDefinition.CharacterID, photo.CharacterIDs)) {
        throw invalid('UserPhoto', 'character-restricted photo equipped on mismatched character');
      }
      requireFields(photo.fields, 'abilities');
      for (const ability of photo.Abilities) {
        requireFields(ability.fields, 'isAvailable');
        if (!ability.IsAvailable) continue;
        requireFields(ability.fields, 'photoAbilityId', 'effectValue');
        nonnegative('photo effect', ability.EffectValue);
        requireFields(index.master.fields, 'PhotoAbility');
        const row = index.photoAbilities.get(ability.PhotoAbilityID);
        if (!row) throw invalid('PhotoAbility', 'missing definition');
        requireFields(row.fields, 'abilityType', 'abilityTargetId', 'conditionCardType', 'conditionLiveType');
        const eligible = photoCondition(row, cardDefinition.Type, liveType);
        const targets = eligible ? photoTargets(row, p.Position, index) : [];
        const type = row.AbilityType;
        if ((type >= 13n && type <= 24n) || (type >= 27n && type <= 33n)) {
          requireFields(row.fields, 'skillId', 'moodType', 'statusEffectType');
          other.push(newNonParameterEffect({
            SourceKind: 'photo', SourceID: ability.PhotoAbilityID, EffectType: type, Value: ability.EffectValue,
            SourceCardID: p.CardID, SourcePosition: p.Position, TargetPositions: targets, PhotoID: id, SkillID: row.SkillID,
            MoodType: row.MoodType, StatusEffectType: row.StatusEffectType, ConditionCardType: row.ConditionCardType,
            ConditionLiveType: row.ConditionLiveType, ConditionSatisfied: eligible,
          }));
          continue;
        }
        if (type < 1n || type > 12n) throw unsupported('PhotoAbility', 'unsupported effect type');
        for (const target of targets) {
          const bonus = effectBonus('photo', id + ':' + ability.PhotoAbilityID, type, ability.EffectValue, p.CardID, p.Position);
          const list = bonuses.get(target);
          if (list) list.push(bonus);
          else bonuses.set(target, [bonus]);
        }
      }
    }
  }
  return [bonuses, other];
}

function scoreBonuses(effects: NonParameterEffect[], position: bigint): ScoreBonusValues {
  const sums = Array<bigint>(8).fill(0n);
  for (const effect of effects) {
    if (effect.EffectType < 17n || effect.EffectType > 24n || !effect.ConditionSatisfied || !effect.TargetPositions.includes(position)) continue;
    const i = Number(effect.EffectType - 17n);
    sums[i] = addBonus(sums[i], effect.Value);
  }
  return newScoreBonusValues({
    BeatAdd: sums[0], BeatMultiplyPermille: sums[1], ActiveSkillAdd: sums[2], ActiveSkillMultiplyPermille: sums[3],
    SpecialSkillAdd: sums[4], SpecialSkillMultiplyPermille: sums[5], CriticalScoreMultiplyPermille: sums[6], AudienceAmountUpPermille: sums[7],
  });
}

export function buildDeckAttributes(
  account: AccountSnapshot, master: MasterTables, deckNumber: bigint, options: BuildOptions,
): DeckAttributes {
  if (options.LiveType < 0n || options.LiveType > 2n) throw unsupported('Live type', 'supported values are unspecified=0, Score=1, Battle=2');
  requireFields(account.fields, 'cards', 'deckPositions', 'characters', 'staffs', 'photos');
  const index = indexMaster(master);
  const positions = deckPositions(account, deckNumber);
  const cards = indexRows(account.Cards, 'UserCard', (v) => checkedID(v.fields, 'cardId', v.CardID));
  const characters = indexRows(account.Characters, 'UserCharacter', (v) => checkedID(v.fields, 'characterId', v.CharacterID));
  const photos = indexRows(account.Photos, 'UserPhoto', (v) => checkedID(v.fields, 'photoId', v.PhotoID));
  for (const p of positions) if (!cards.has(p.CardID)) throw invalid('UserCard', 'deck card is missing');
  const [yell, effects] = globalYell(account.Cards, index);
  const staff = staffBonuses(account.Staffs, index);
  const [photo, photoEffects] = photoBonuses(positions, cards, photos, index, options.LiveType);
  const allEffects = [...effects, ...photoEffects];
  const setting = index.setting();
  requireFields(setting.fields, 'liveMaxParameterBonusPermil');
  nonnegative('parameter bonus cap', setting.LiveMaxParameterBonusPermille);
  const result = newDeckAttributes({
    DeckNumber: deckNumber, NonParameterEffects: allEffects, ParameterBonusCap: setting.LiveMaxParameterBonusPermille, Rules: ['P001', 'P002'],
  });
  const company = new CompanyBonusResolver(account.Characters, index);
  for (const p of positions) {
    const card = cards.get(p.CardID)!;
    const definition = index.card(p.CardID);
    requireFields(definition.fields, 'characterId', 'type');
    const character = characters.get(definition.CharacterID);
    if (!character) throw invalid('UserCharacter', 'deck character is missing');
    cardParameters(card, index, true);
    const raw = cardParameters(card, index, false);
    const bonuses = [...yell, ...staff, ...accessoryBonuses(p, index), ...(photo.get(p.Position) ?? [])];
    for (const bonus of company.forCharacter(character)) {
      requireFields(bonus.fields, 'bonusParameterType', 'bonusParameterUpPermil');
      nonnegative('Company bonus', bonus.UpPermille);
      bonuses.push(newBonusContribution({
        SourceKind: 'company', SourceID: character.CharacterID, Parameter: parameterName(bonus.ParameterType),
        Permille: bonus.UpPermille, SourceCardID: p.CardID,
      }));
    }
    const parameters = newParameterValues();
    for (const [i, key] of parameterKeys.entries()) {
      let permille = 0n, flat = 0n;
      for (const bonus of bonuses) {
        if (bonus.Parameter !== parameterNames[i]) continue;
        permille = addBonus(permille, bonus.Permille);
        flat = addBonus(flat, bonus.Flat);
      }
      parameters[key] = computeDeckParameter(raw[key], permille, flat, result.ParameterBonusCap);
    }
    result.Cards.push(newDeckCardAttributes({
      Position: p.Position, CardID: p.CardID, CharacterID: definition.CharacterID, CardType: definition.Type,
      Level: card.Level, RawParameters: raw, Parameters: parameters, Bonuses: bonuses, ScoreBonuses: scoreBonuses(allEffects, p.Position),
    }));
  }
  if (company.averagedBonuses) result.Rules.push('P003-company-normal-average-v1');
  return result;
}
