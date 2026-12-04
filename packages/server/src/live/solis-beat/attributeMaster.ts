import type { AccountSnapshot, DeckPosition, MasterTables } from './records.ts';
import { invalid, unsupported } from './masterErrors.ts';
import { maxInt64 } from './parameters.ts';

export const parameterNames = ['dance', 'vocal', 'visual', 'stamina', 'mental', 'technique'] as const;
export const parameterKeys = ['Dance', 'Vocal', 'Visual', 'Stamina', 'Mental', 'Technique'] as const;

export function requireFields(fields: Set<string> | undefined, ...names: string[]): void {
  if (!fields) return;
  for (const name of names) if (!fields.has(name)) throw invalid(name, 'required field is absent or null');
}

export function nonnegative(name: string, ...values: bigint[]): void {
  if (values.some((v) => v < 0n)) throw invalid(name, 'must be nonnegative');
}

export function addBonus(a: bigint, b: bigint): bigint {
  nonnegative('bonus', a, b);
  if (a + b > maxInt64) throw unsupported('bonus', 'int64 aggregation overflow');
  return a + b;
}

export function parameterName(type: bigint): string {
  if (type < 1n || type > 6n) throw unsupported('parameter type', 'unsupported type');
  return parameterNames[Number(type - 1n)];
}

export function checkedID(fields: Set<string> | undefined, name: string, value: string): string {
  requireFields(fields, name);
  if (!value) throw invalid(name, 'identifier must not be empty');
  return value;
}

export function indexRows<T, K>(rows: T[], name: string, key: (row: T) => K): Map<K, T> {
  const result = new Map<K, T>();
  for (const row of rows) {
    const k = key(row);
    if (result.has(k)) throw invalid(name, 'duplicate definition');
    result.set(k, row);
  }
  return result;
}

export function indexMaster(master: MasterTables) {
  const byID = <T extends { fields: Set<string> | undefined; ID: string }>(rows: T[], name: string) =>
    indexRows(rows, name, (v) => checkedID(v.fields, 'id', v.ID));
  const cards = byID(master.Cards, 'Card');
  const parameters = indexRows(master.CardParameters, 'CardParameter', (v) => {
    requireFields(v.fields, 'id', 'level');
    nonnegative('level', v.Level);
    return v.ID + ':' + v.Level;
  });
  const rarities = indexRows(master.CardRarities, 'CardRarity', (v) => {
    requireFields(v.fields, 'rarity');
    return v.Rarity;
  });
  const abilities = byID(master.LiveAbilities, 'LiveAbility');
  const staffs = indexRows(master.StaffLevels, 'StaffLevel', (v) => {
    requireFields(v.fields, 'parameterType', 'level');
    return v.ParameterType + ':' + v.Level;
  });
  return {
    master, cards, parameters, rarities, abilities, staffs,
    accessories: byID(master.Accessories, 'Accessory'),
    photoAbilities: byID(master.PhotoAbilities, 'PhotoAbility'),
    photoTargets: byID(master.PhotoTargets, 'PhotoAbilityTarget'),
    characters: byID(master.Characters, 'Character'),
    setting() {
      requireFields(master.fields, 'Setting');
      if (master.Settings.length !== 1) throw invalid('Setting', 'must contain exactly one definition');
      return master.Settings[0];
    },
    card(id: string) {
      requireFields(master.fields, 'Card');
      const row = cards.get(id);
      if (!row) throw invalid('Card', 'missing definition');
      return row;
    },
  };
}

export type AttributeMaster = ReturnType<typeof indexMaster>;

export function deckPositions(account: AccountSnapshot, deckNumber: bigint): DeckPosition[] {
  nonnegative('deck number', deckNumber);
  requireFields(account.fields, 'cards', 'deckPositions');
  const positions = new Set<bigint>();
  const cards = new Set<string>();
  const result: DeckPosition[] = [];
  for (const row of account.DeckPositions) {
    requireFields(row.fields, 'number');
    if (row.Number !== deckNumber) continue;
    requireFields(row.fields, 'position', 'cardId');
    if (row.Position < 1n || row.Position > 5n || positions.has(row.Position) || cards.has(row.CardID)) {
      throw invalid('deck positions', 'invalid or duplicate position/card');
    }
    positions.add(row.Position);
    cards.add(row.CardID);
    result.push(row);
  }
  if (result.length !== 5) throw invalid('deck positions', 'a supported deck requires positions 1 through 5');
  return result.sort((a, b) => Number(a.Position - b.Position));
}
