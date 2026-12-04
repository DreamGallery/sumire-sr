import { newCompanyParameterBonus, type CompanyParameterBonus, type UserCharacter } from './records.ts';
import { addBonus, nonnegative, parameterName, requireFields, type AttributeMaster } from './attributeMaster.ts';
import { invalid, unsupported } from './masterErrors.ts';
import { maxInt32 } from './parameters.ts';

/** Special characters inherit bonuses from the floored average points of normal characters. */
export class CompanyBonusResolver {
  readonly characters: UserCharacter[];
  readonly index: AttributeMaster;
  averagedBonuses: CompanyParameterBonus[] | undefined;

  constructor(characters: UserCharacter[], index: AttributeMaster) {
    this.characters = characters;
    this.index = index;
  }

  characterType(id: string): bigint {
    requireFields(this.index.master.fields, 'Character');
    const row = this.index.characters.get(id);
    if (!row) throw invalid('Character', 'missing definition');
    requireFields(row.fields, 'type');
    if (row.Type < 1n || row.Type > 4n) throw unsupported('company bonus', 'unsupported character type');
    return row.Type;
  }

  forCharacter(character: UserCharacter): CompanyParameterBonus[] {
    switch (this.characterType(character.CharacterID)) {
      case 1n:
        requireFields(character.fields, 'companyBonusParameterInfos');
        return character.CompanyBonusParameterInfos;
      case 3n:
      case 4n:
        return this.averagedBonuses ??= this.bonusesAtPoint(this.normalAveragePoint());
      default:
        throw unsupported('company bonus', 'unsupported deck character type');
    }
  }

  private normalAveragePoint(): bigint {
    let sum = 0n, count = 0;
    for (const row of this.characters) {
      if (this.characterType(row.CharacterID) !== 1n) continue;
      requireFields(row.fields, 'companyEnjoyPoint');
      nonnegative('company enjoy point', row.CompanyEnjoyPoint);
      sum = addBonus(sum, row.CompanyEnjoyPoint);
      count++;
    }
    if (!count) throw invalid('company enjoy point', 'normal-character average requires a nonempty collection');
    // The client uses a binary64 LINQ Average before flooring.
    const average = Math.floor(Number(sum) / count);
    if (!Number.isFinite(average) || average >= 2 ** 63) throw unsupported('company enjoy point', 'average conversion exceeds int64');
    return BigInt(average);
  }

  private bonusesAtPoint(point: bigint): CompanyParameterBonus[] {
    requireFields(this.index.master.fields, 'CompanyEnjoyCharacterLevel');
    const levels = [...this.index.master.CompanyEnjoyCharacterLevels].sort((a, b) => Number(a.LevelKey - b.LevelKey));
    if (!levels.length) throw invalid('CompanyEnjoyCharacterLevel', 'must contain definitions');
    const sums = Array<bigint>(6).fill(0n);
    for (const [i, level] of levels.entries()) {
      requireFields(level.fields, 'levelKey', 'requiredPoint', 'bonusParameterType', 'bonusParameterUpPermil');
      if (level.LevelKey <= 0n || (i && level.LevelKey === levels[i - 1].LevelKey)) {
        throw invalid('CompanyEnjoyCharacterLevel', 'invalid or duplicate level key');
      }
      if (level.LevelKey > maxInt32 || level.UpPermille > maxInt32) throw invalid('CompanyEnjoyCharacterLevel', 'level key and bonus must fit source int32 fields');
      nonnegative('CompanyEnjoyCharacterLevel', level.RequiredPoint, level.UpPermille);
      if (i && level.RequiredPoint <= levels[i - 1].RequiredPoint) {
        throw unsupported('CompanyEnjoyCharacterLevel', 'point thresholds must strictly increase with level key');
      }
      if (!level.ParameterType && !level.UpPermille) continue;
      parameterName(level.ParameterType);
      const index = Number(level.ParameterType - 1n);
      if (level.RequiredPoint <= point) sums[index] = addBonus(sums[index], level.UpPermille);
    }
    return sums.map((value, i) => newCompanyParameterBonus({ ParameterType: BigInt(i + 1), UpPermille: value }));
  }
}
