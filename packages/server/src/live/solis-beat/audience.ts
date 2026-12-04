import {
  type AccountSnapshot, type AudienceCandidates, type MasterTables, type Setting,
  newAudienceCandidates, newAudienceCardCandidate,
} from './records.ts';
import { addBonus, checkedID, deckPositions, indexMaster, indexRows, requireFields } from './attributeMaster.ts';
import { invalid, unsupported } from './masterErrors.ts';
import { computeAudienceCandidate } from './parameters.ts';

function candidateFromFans(fans: bigint[], setting: Setting): bigint {
  requireFields(setting.fields, 'liveLightFanAmountWeightPermil', 'liveMiddleFanAmountWeightPermil',
    'liveHeavyFanAmountWeightPermil', 'liveMinimumGuaranteedAudienceAmount');
  return computeAudienceCandidate(fans[0], fans[1], fans[2],
    setting.LiveLightFanAmountWeightPermille, setting.LiveMiddleFanAmountWeightPermille, setting.LiveHeavyFanAmountWeightPermille,
    setting.LiveMinimumGuaranteedAudienceAmount);
}

export function buildAudienceCandidates(account: AccountSnapshot, master: MasterTables, deckNumber: bigint): AudienceCandidates {
  requireFields(account.fields, 'cards', 'deckPositions', 'characters');
  const index = indexMaster(master);
  const setting = index.setting();
  requireFields(master.fields, 'Character');
  const characters = indexRows(account.Characters, 'UserCharacter', (v) => checkedID(v.fields, 'characterId', v.CharacterID));
  const raw = new Map<string, bigint>();
  const sums = [0n, 0n, 0n];
  let count = 0n;
  for (const row of account.Characters) {
    requireFields(row.fields, 'lightFanAmount', 'middleFanAmount', 'heavyFanAmount', 'audienceCandidateAmount');
    const definition = index.characters.get(row.CharacterID);
    if (!definition) throw invalid('Character', 'missing definition');
    requireFields(definition.fields, 'type');
    const fans = [row.LightFanAmount, row.MiddleFanAmount, row.HeavyFanAmount];
    const candidate = candidateFromFans(fans, setting);
    if (candidate !== row.AudienceCandidateAmount) throw invalid('UserCharacter', 'audience candidate disagrees with fan arithmetic');
    raw.set(row.CharacterID, candidate);
    if (definition.Type === 1n) {
      count++;
      fans.forEach((value, i) => { sums[i] = addBonus(sums[i], value); });
    }
  }
  const average = candidateFromFans(sums.map((v) => v / (count || 1n)), setting);
  const cards = indexRows(account.Cards, 'UserCard', (v) => checkedID(v.fields, 'cardId', v.CardID));
  const result = newAudienceCandidates({ DeckNumber: deckNumber, NormalCharacterAverageCandidate: average });
  for (const position of deckPositions(account, deckNumber)) {
    if (!cards.has(position.CardID)) throw invalid('UserCard', 'deck card is missing');
    const card = index.card(position.CardID);
    requireFields(card.fields, 'characterId');
    if (!characters.has(card.CharacterID)) throw invalid('UserCharacter', 'deck character is missing');
    const character = index.characters.get(card.CharacterID);
    if (!character) throw invalid('Character', 'missing definition');
    if (![1n, 3n, 4n].includes(character.Type)) throw unsupported('audience candidate', 'unsupported character type');
    const candidate = raw.get(card.CharacterID)!;
    result.Cards.push(newAudienceCardCandidate({
      Position: position.Position, CardID: position.CardID, CharacterID: card.CharacterID, RawCandidate: candidate,
      ClientModifiedCandidate: character.Type === 1n ? candidate : average, UsesNormalCharacterAverage: character.Type !== 1n,
    }));
  }
  return result;
}
