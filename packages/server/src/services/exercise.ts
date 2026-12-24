// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { withPlayerTx, type Executor } from '../db/tx.ts';
import {
  AllocateAudience, emptyCardData, type LiveDeckCard, type LiveUserInfo, type PreparedLiveInput, type Quest,
} from '../live/index.ts';
import { score64, scoreValue } from '../live/score64.ts';
import { getPhotoAbility, listCharacters } from '../master/index.ts';
import { resolveRewardRefs } from '../master/reward.ts';
import { accountOf, commonResponse, playerForAccount } from './activity.ts';
import { NotImplementedError } from './errors.ts';
import { exerciseLineup } from './exerciseDeck.ts';
import { simulateChallenge } from './failedLive.ts';
import { register } from './handlers.ts';
import {
  accessoryPhotoTypes, addLiveBonus, applyLiveCardStats, applyPreparedPhotoBonuses,
  grantLiveResource, liveBaseStats, liveCardAttribute, liveClearRankPatterns, newLiveInput,
  prepareLiveQuestBonus, resolveLiveSkills, type PreparedPhotoBonus,
} from './liveInput.ts';
import { unlockLiveMusic } from './liveMusic.ts';
import { liveEngine } from './liveScoring.ts';
import { getSingleton, listElements, putElements } from './playerState.ts';
import { clearedToday } from './quest.ts';

type Lineup = Awaited<ReturnType<typeof exerciseLineup>>;

// Solis Exercise calibration. The seed makes a lesson repeatable. These
// coefficients are local estimates for the tutorial songs only.
const beatRates = new Map([
  ['music-hsm-001', 57], ['music-sun-001', 54], ['music-moon-001', 49], ['music-hsm-002', 50],
  ['music-hsm-005', 52], ['music-tri-001', 57], ['music-unit-003', 52],
]);

async function rentalEquipment(
  lineup: Lineup, slot: Decoded, cardType: number, bonuses: Map<number, number>, photos: PreparedPhotoBonus[],
) {
  for (const id of [slot.Part1AccessoryId, slot.Part2AccessoryId]) {
    if (!id) continue;
    const accessory = lineup.accessories.get(id);
    if (!accessory) throw new Error('Exercise: missing accessory');
    for (const part of ['Param1', 'Param2']) {
      const type = accessory[part + 'Type'];
      if (!type) continue;
      const [flat, ratio, valid] = accessoryPhotoTypes(type);
      if (!valid) throw new Error('Exercise: invalid accessory parameter');
      addLiveBonus(bonuses, flat, accessory[part + 'Value'] ?? 0);
      addLiveBonus(bonuses, ratio, accessory[part + 'Permil'] ?? 0);
    }
  }
  for (const id of slot.PhotoAllInOneIds ?? []) {
    const photo = lineup.photos.get(id);
    if (!photo) throw new Error('Exercise: missing photo');
    for (const ability of photo.Abilities ?? []) {
      if (ability.MissionId) continue;
      const def = await getPhotoAbility(ability.PhotoAbilityId);
      if (!def) throw new Error('Exercise: missing photo ability');
      if (def.MoodType && def.MoodType !== lineup.quest.MoodType) continue;
      if (def.ConditionCardType && def.ConditionCardType !== cardType) continue;
      if (def.ConditionLiveType && def.ConditionLiveType !== 1) continue;
      photos.push({ Source: slot.Position, Definition: def, Amount: ability.EffectValue ?? 0 });
    }
  }
}

async function exerciseInput(playerId: string, lineup: Lineup, tx: Executor): Promise<PreparedLiveInput> {
  const { exercise, quest, positions, user, costumes } = lineup;
  // Different RNG implementations need different fixed seeds for the same
  // teaching outcomes. One seed per engine covers all seven basic lessons.
  const seed = liveEngine() === 'legacy' ? 240n : 216n;
  const { input, music, reference } = await newLiveInput(quest as Quest, seed, tx);
  input.DisableBaseCriticalRate = exercise.Order <= 7;
  input.BeatScoreCoefficientPermil = beatRates.get(quest.MusicId) ?? input.BeatScoreCoefficientPermil;
  const profile = await getSingleton(playerId, 'User', tx);
  const cards: LiveDeckCard[] = [];
  const self: LiveUserInfo = {
    Index: 1, Name: profile?.Name, EmblemId: profile?.EmblemId,
    UserDeck: { Cards: cards, BonusSkills: [] },
  };
  input.Users = [self];
  const photos: PreparedPhotoBonus[] = [];
  const characters = await listCharacters();
  for (const [i, slot] of positions.entries()) {
    const master = lineup.cards.get(slot.CardId) as Parameters<typeof liveBaseStats>[0];
    const character = characters.find(c => c.Id === master.CharacterId);
    if (!character) throw new Error('Exercise: missing character');
    const base = await liveBaseStats(master, user.CardLevel, user.CardRarity);
    const added = (field: string) => (user[field] ?? 0) + (slot[field] ?? 0);
    const card: LiveDeckCard = {
      Index: slot.Position, CardId: master.Id, Level: user.CardLevel, Rarity: user.CardRarity,
      Vocal: base.Vocal + added('AddVocal'), Dance: base.Dance + added('AddDance'),
      Visual: base.Visual + added('AddVisual'), Stamina: base.Stamina + added('AddStamina'),
      Mental: Number(input.Setting.CardDefaultMental) + added('AddMental'),
      Technique: Number(input.Setting.CardDefaultTechnique) + added('AddTechnique'),
      SkillLevel1: user.SkillLevel1, SkillLevel2: user.SkillLevel2, SkillLevel3: user.SkillLevel3,
      DisplayCharacterId: costumes[i].CharacterId, DisplayCostumeId: costumes[i].CostumeId,
      DisplayHairId: costumes[i].HairId, Skills: [],
    };
    // ExerciseUser can keep individual skills locked regardless of card level.
    for (const [index, id] of [master.SkillId1, master.SkillId2, master.SkillId3].entries()) {
      const level = user['SkillLevel' + (index + 1)];
      if (id && level > 0) card.Skills!.push({ Index: index + 1, SkillId: id, SkillLevel: level, PossessionType: 1 });
    }
    const data = {
      ...emptyCardData(), CharacterID: character.Id, GroupID: character.CharacterGroupId ?? '',
      Type: master.Type ?? 0, Attribute: liveCardAttribute(master), LightFans: user.LightFanAmount ?? 0,
      MiddleFans: user.MiddleFanAmount ?? 0, HeavyFans: user.HeavyFanAmount ?? 0,
    };
    await rentalEquipment(lineup, slot, data.Type, data.Bonuses, photos);
    input.Cards.set(slot.Position, data);
    cards.push(card);
  }
  await applyPreparedPhotoBonuses(input, self, photos, tx);
  const actors = cards.map(card => {
    const data = input.Cards.get(card.Index!)!;
    applyLiveCardStats(card, data.Bonuses);
    card.StartStamina = card.Stamina;
    return data;
  });
  const audience = AllocateAudience(actors, quest.MaxCapacity, input.Setting);
  cards.forEach((card, i) => { card.AudienceAmount = audience[i]; });
  await prepareLiveQuestBonus(input, tx);
  await resolveLiveSkills(input, tx);
  return { ...input, music, referenceChart: reference, characters, advantage: null };
}

register('Exercise:Start', async ctx => {
  const player = await playerForAccount(accountOf(ctx), ctx.name);
  return withPlayerTx(player.id, async tx => {
    const lineup = await exerciseLineup(player.id, ctx.request?.ExerciseId, tx);
    const { exercise, quest, positions } = lineup;
    // Battle lessons have no opponent in the client master.
    if (!quest.ClearScore) throw new NotImplementedError(ctx.name);
    const input = await exerciseInput(player.id, lineup, tx);
    const result = await simulateChallenge(input, {
      Name: '', Positions: positions.map(p => ({ ...p, PhotoIds: p.PhotoAllInOneIds })),
    }, { playerId: player.id, tx, stage: [ctx.name, exercise.Id, quest.Id] });
    result.DetailLogId = quest.Id;
    const progress: Decoded = (await listElements(player.id, 'Quests', tx)).find(q => q.QuestId === quest.Id)
      ?? { QuestId: quest.Id };
    const now = Date.now();
    const updated: Decoded = { Quests: [progress] };
    const rewards: Decoded[] = [];
    if (!clearedToday(progress.LastClearedTime, now)) progress.DailyClearCount = 0;
    if (result.Cleared) {
      if (!progress.LastClearedTime && exercise.RewardId) {
        const grants = await resolveRewardRefs([exercise.RewardId]);
        if (!grants.length) throw new Error('Exercise: missing first-clear reward');
        for (const grant of grants) {
          rewards.push(...await grantLiveResource(
            player.id, grant.resourceType, grant.resourceId, grant.amount, updated, tx,
          ));
        }
      }
      const score = score64(result.UserInfos?.[0]?.UserResult?.Score);
      if (score > score64(progress.HighestScore)) {
        progress.HighestScore = scoreValue(score);
        progress.HighestScoreTime = now;
      }
      progress.DailyClearCount = (progress.DailyClearCount ?? 0) + 1;
      progress.LastClearedTime = now;
      await unlockLiveMusic(player.id, quest.MusicId, updated, tx);
    }
    await putElements(player.id, 'Quests', updated.Quests, tx);
    // The first attempt initializes an ID-only area even on failure.
    // Only the lesson quest's clear time unlocks the next lesson.
    if (!(await listElements(player.id, 'Areas', tx)).some(a => a.AreaId === quest.AreaId)) {
      updated.Areas = [{ AreaId: quest.AreaId }];
      await putElements(player.id, 'Areas', updated.Areas, tx);
    }
    return {
      __msg: ctx.responseShape, QuestId: quest.Id, Result: result,
      RankPatterns: liveClearRankPatterns(quest.ClearScore), ClearRewards: rewards,
      CommonResponse: commonResponse(updated),
    };
  });
}, { ownsState: true });
