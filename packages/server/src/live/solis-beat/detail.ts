import {
  newDrawBaseScale, newOpeningStatusEffect, newSoloContribution, newSoloDetailResult,
  type DrawBaseScale, type OpeningStatusEffect, type SoloContribution, type SoloDetailResult,
  type SoloParsedEfficacy, type SoloSkillRuntime, type SoloTriggerContext, type TransitionSkillLevel,
} from './records.ts';
import {
  computeSoloStatusValue, soloMechByStatus,
  soloCatScore, soloCatStatus, soloCatFixedRecovery, soloCatRatioRecovery, soloCatWeaknessRecovery,
  soloCatWeaknessInversion, soloCatExtendDuration, soloCatIncreaseGrade, soloCatCooldownReduce,
  soloCatCooldownIncrease, soloCatPassiveCooldownReset, soloCatLiveBonusCooldownReduce,
  soloCatMigrateBeforeActive, soloCatMigrateBeforeSpecial, soloCatTransferStatus, soloCatTransferAllStrength,
  soloCatStatusChange, soloCatStaminaConsume, soloCatEraseStatus, soloCatEraseAllStrength,
  soloCatDecreaseGrade, soloCatOpponentNoop,
} from './master.ts';
import { evaluateSoloTrigger, selectSoloTargetSlots } from './targets.ts';
import { invalid, unsupported } from './masterErrors.ts';
import { maxInt32 } from './parameters.ts';
import { addStrengthModifier, capReleaseGrades, ceilGradePermille, rawStatusGrades, releasedGradeCap } from './soloState.ts';
import { validateDrawPermilValue, validateDetailDrawPermilsForSkill, type SoloLiveState } from './solo.ts';
import {
  activationCountEffectiveRate, clientCoreFanRatePermille, coreFanEffectiveRate, cumulativeStaminaEffectiveRate,
  floatToInt64, floorPermilleProductWithFlat, lowComboEffectiveRate, lowComboScoreLimit,
  remainingStaminaScoreRate, skillScoreRateFromCombo, staminaScoreRate, successRateEffectiveRate,
} from './scoreMath.ts';

const RULE = 'live-state-general-solo-v1';

export function consumeWeaknessPrevention(state: SoloLiveState, slot: number): void {
  const active = state.active[slot];
  const i = active.findIndex(({ effect }) => effect.StatusType === 15 && effect.Grade > 0n);
  if (i < 0) return;
  active[i].effect.Grade--;
  if (active[i].effect.Grade <= 0n) active.splice(i, 1);
}

export function strengthCountCapDelta(state: SoloLiveState, slot: number): bigint {
  let maximum = 0n;
  for (const { effect, capDelta } of state.active[slot]) {
    if (effect.StatusType !== 59 || effect.RemainingCharts <= 0) continue;
    const delta = capDelta > 0n ? capDelta : effect.Value;
    if (delta > maximum) maximum = delta;
  }
  return maximum;
}

/** Apply the efficacy-specific part of a skill's rate before the common multipliers. */
function effectiveRate(
  state: SoloLiveState, slot: number, level: TransitionSkillLevel, parsed: SoloParsedEfficacy,
  ctx: SoloTriggerContext, fee: bigint, audience: bigint, statuses: Map<number, OpeningStatusEffect>,
): bigint {
  const card = state.cards[slot];
  const quest = state.quest;
  const nominal = parsed.ratePermille;
  const team = Math.floor(slot / 5);
  switch (parsed.efficacy.Type) {
    case 4n: {
      const [weights, sum] = state.audienceWeightsAndDirectBonus(slot, audience);
      if (sum <= 0n) return nominal;
      const share = weights[slot] * 1000n / sum;
      const remaining = 1000n - (share < 0n ? 0n : share > 1000n ? 1000n : share);
      return BigInt.asIntN(64, nominal * (1_000_000_000n + 450n * remaining * remaining) / 1_000_000_000n);
    }
    case 5n: {
      let rate = clientCoreFanRatePermille(card.LightFans, card.MiddleFans, card.HeavyFans);
      if (card.LightFans === 0n && card.MiddleFans === 0n && card.HeavyFans === 0n) rate = state.fanEngagePermil[team];
      return rate > 0n ? coreFanEffectiveRate(nominal, rate, 1000n) : nominal;
    }
    case 6n:
    case 7n: {
      const deficit = parsed.efficacy.Type === 7n;
      const maximum = state.maxStamina[slot];
      if (maximum <= 0n) throw invalid('Card', `positive MaxStamina required for ${deficit ? 'deficit' : 'remaining'} stamina score`);
      return remainingStaminaScoreRate(nominal, deficit ? maximum - card.Stamina : card.Stamina, maximum);
    }
    case 8n:
      return skillScoreRateFromCombo(nominal, state.combos[team]);
    case 9n: {
      let count = 0n;
      for (const status of statuses.keys()) {
        if (state.master.StrengthSt.get(status)) count++;
      }
      let limit = 9n;
      if (statuses.has(59)) {
        const delta = strengthCountCapDelta(state, slot);
        if (delta <= 0n) throw unsupported(RULE, 'missing positive strength effect count limit increase for status 59');
        limit += delta;
      }
      return floatToInt64(Number(nominal) * (1 + Number(140n * (count < limit ? count : limit)) / 1000));
    }
    case 10n: {
      const trigger = state.master.Triggers.get(parsed.altTriggerID);
      if (!trigger) throw invalid('SkillTrigger', 'missing alt trigger ' + parsed.altTriggerID);
      return evaluateSoloTrigger(trigger, ctx, state, state.master)[0] ? parsed.altRatePermille : nominal;
    }
    case 36n: {
      const status = parsed.fromStatus;
      if (status === 0) return nominal;
      const grade = statuses.get(status)?.Grade ?? 0n;
      const step = status === 6 || status === 8 ? 63n : status === 7 ? 67n : status === 11 ? 70n : 60n;
      return floatToInt64(Number(nominal) * (1 + Number(BigInt.asIntN(64, step * grade)) / 1000));
    }
    case 39n: {
      const prior = state.actCounts[slot] - 1n;
      return activationCountEffectiveRate(nominal, prior > 0n ? prior : 0n);
    }
    case 43n:
      return cumulativeStaminaEffectiveRate(nominal, state.cumStaminaPaid[slot]);
    case 54n: {
      let base: bigint;
      if (quest.MentalThreshold > 0n) {
        let pressure = 1000n;
        if (quest.QuestPressureID) {
          const weight = state.master.QuestPressures.get(quest.QuestPressureID);
          if (weight === undefined) throw invalid('QuestPressure', `missing QuestPressure ${quest.QuestPressureID} for quest ${quest.ID}`);
          if (weight <= 0n) throw invalid('QuestPressure', `non-positive weightPermil for QuestPressure ${quest.QuestPressureID} on quest ${quest.ID}`);
          pressure = weight;
        }
        let numerator = card.Mental * 1_000_000n;
        let denominator = quest.MentalThreshold * pressure;
        if (audience > 0n && audience < quest.MaxCapacity) {
          numerator *= audience;
          denominator *= quest.MaxCapacity;
        }
        base = BigInt.asIntN(64, numerator / denominator);
      } else {
        base = level.ProbabilityPermille >= 1000n ? 2000n : level.ProbabilityPermille;
      }
      const success = base + (statuses.get(13)?.Value ?? 0n);
      return successRateEffectiveRate(nominal, success < 2000n ? success : 2000n);
    }
    case 55n:
      return staminaScoreRate(nominal, fee);
    case 67n:
      return lowComboEffectiveRate(state.combos[team], nominal, lowComboScoreLimit);
    case 68n: {
      const group = state.master.CharacterGroups.get(parsed.charGroupToken);
      if (!group) throw invalid('CharacterGroup', 'missing character group ' + parsed.charGroupToken);
      let count = 0n;
      for (const member of state.charIDs.slice(team * 5, team * 5 + 5)) {
        if (group.get(member)) count++;
      }
      return BigInt.asIntN(64, nominal * (1000n + 330n * count)) / 1000n;
    }
    default:
      return nominal;
  }
}

export function computeSkillDetailScoreWithScale(
  state: SoloLiveState, category: bigint, slot: number, level: TransitionSkillLevel, parsed: SoloParsedEfficacy,
  ctx: SoloTriggerContext, fee: bigint, critical: boolean, draw: bigint, audience: bigint,
): [bigint, DrawBaseScale | undefined] {
  const card = state.cards[slot];
  const statuses = new Map(state.projectEffects(slot).map((effect) => [effect.StatusType, effect]));
  const value = (status: number) => statuses.get(status)?.Value ?? 0n;
  const copied = parsed.efficacy.Type === 70n;
  let rate = effectiveRate(state, slot, level, parsed, ctx, fee, audience, statuses);
  let staticBonus: bigint, flat: bigint, questWeight: bigint;
  let runtimeBonus = value(4);
  switch (category) {
    case 1n:
      if (!copied) rate += value(21);
      staticBonus = card.StaticSPBonus;
      flat = card.StaticFlatSPAdd;
      if (copied && value(21) > 0n) flat += card.StaticFlatSPAdd;
      questWeight = state.quest.SpecialSkillWeightPermil;
      runtimeBonus += value(12) + value(14);
      break;
    case 2n:
      if (!copied) rate += value(22);
      staticBonus = card.StaticABonus;
      flat = card.StaticFlatAAdd;
      if (copied && value(22) > 0n) flat += card.StaticFlatAAdd;
      questWeight = state.quest.ActiveSkillWeightPermil;
      runtimeBonus += value(6) + value(14);
      break;
    default:
      staticBonus = card.StaticPassiveBonus;
      flat = copied ? 0n : card.StaticFlatPassive;
      questWeight = 1000n;
      if (copied || category === 3n) runtimeBonus += value(17) + value(14);
  }
  if (questWeight === 0n) questWeight = 1000n;
  const bonus = 1000n + staticBonus + runtimeBonus;
  const criticalFactor = critical ? 1500n + card.StaticCritBonus + value(8) : 1000n;
  const advantage = state.characterAdvantageFactor(slot);
  if (copied) {
    const targets = selectSoloTargetSlots(parsed.target, slot, ctx, state, ctx.TriggeredSlots);
    const target = targets[0] ?? 0;
    const base = target ? state.cardScores[target - 1] : 0n;
    const factors = [rate, questWeight, bonus, criticalFactor];
    if (advantage !== 1000n) factors.push(advantage);
    const score = floorPermilleProductWithFlat(RULE, base, flat, ...factors, draw);
    return [score, newDrawBaseScale({
      TargetCardIndex: target, TargetBaseScore: base, FlatAdd: flat,
      ScaleNumerator: factors.reduce((product, factor) => product * factor, 1n).toString(),
      ScaleDenomPow: factors.length + 1,
    })];
  }
  const lane = state.lanes[slot % 5];
  const attribute = lane === 1n ? card.Dance : lane === 3n ? card.Visual : card.Vocal;
  const [base, delta] = state.audienceFactor(slot, audience);
  const factors = [rate, questWeight, base + delta, state.comboFactor(slot), bonus, criticalFactor];
  if (advantage !== 1000n) factors.push(advantage);
  return [floorPermilleProductWithFlat(RULE, attribute, flat, ...factors, draw), undefined];
}

export function computeSkillDetailScore(
  state: SoloLiveState, category: bigint, slot: number, level: TransitionSkillLevel, parsed: SoloParsedEfficacy,
  ctx: SoloTriggerContext, fee: bigint, critical: boolean, draw: bigint, audience: bigint,
): bigint {
  return computeSkillDetailScoreWithScale(state, category, slot, level, parsed, ctx, fee, critical, draw, audience)[0];
}

/** The same effect can move to multiple cards; each card owns its grade and duration. */
function copyContribution(source: SoloContribution): SoloContribution {
  return { ...source, effect: { ...source.effect } };
}

function increaseGrades(state: SoloLiveState, slot: number, amount: bigint): void {
  const active = state.active[slot];
  const longest = new Map<number, number>();
  for (const [index, entry] of active.entries()) {
    const status = entry.effect.StatusType;
    if (entry.effect.Grade <= 0n || entry.unit1 <= 0n || !state.master.StrengthSt.get(status)) continue;
    const prior = longest.get(status);
    if (prior === undefined || entry.effect.RemainingCharts > active[prior].effect.RemainingCharts) {
      longest.set(status, index);
    }
  }
  for (const index of [...longest.values()].sort((a, b) => a - b)) {
    const entry = copyContribution(active[index]);
    entry.effect.Grade = amount;
    computeSoloStatusValue(entry.effect, entry.unit1);
    active.push(entry);
  }
}

function reduceSkillCooldowns(skills: SoloSkillRuntime[], beats: bigint): void {
  for (const { status } of skills) {
    if (status.CoolTime > 0n) status.CoolTime = status.CoolTime > beats ? status.CoolTime - beats : 0n;
  }
}

function invertGradeRestrictions(state: SoloLiveState, slot: number, restrictions: SoloContribution[], rateLimit: bigint,
                                sourceCard: number, sourceSkill: number): void {
  // The longest restriction supplies the underlying rate. Shorter ones can add to it up to the limit.
  restrictions.sort((a, b) => b.effect.RemainingCharts - a.effect.RemainingCharts);
  const active = state.active[slot];
  const releases = capReleaseGrades(active, rawStatusGrades(active));
  const maxima = new Map<number, bigint>();
  for (const row of state.projectEffects(slot)) {
    if (row.Grade > 0n && state.master.StrengthSt.get(row.StatusType)) {
      maxima.set(row.StatusType, releasedGradeCap(row, releases.get(row.StatusType) ?? 0n));
    }
  }
  const bonuses: SoloContribution[] = [];
  for (const grant of active) {
    const status = grant.effect.StatusType;
    const maximum = maxima.get(status);
    if (!maximum || grant.effect.Grade <= 0n || grant.unit1 <= 0n) continue;
    maxima.delete(status);
    let rate = 0n, awarded = 0n;
    for (const { effect } of restrictions) {
      rate += effect.Value < rateLimit - rate ? effect.Value : rateLimit - rate;
      const total = ceilGradePermille(maximum, rate);
      if (total > awarded) {
        const bonus = copyContribution(grant);
        bonus.effect.Grade = total - awarded;
        bonus.effect.RemainingCharts = effect.RemainingCharts;
        bonus.sourceCard = sourceCard;
        bonus.sourceSkill = sourceSkill;
        computeSoloStatusValue(bonus.effect, bonus.unit1);
        bonuses.push(bonus);
        awarded = total;
      }
      if (rate === rateLimit) break;
    }
  }
  state.active[slot] = active.concat(bonuses);
}

function invertWeaknesses(state: SoloLiveState, slot: number, sourceCard: number, sourceSkill: number): void {
  const restrictions = state.active[slot].filter(entry => entry.effect.StatusType === 1008);
  const rate = restrictions.length ? state.projectedStatusValue(slot, 1008) : 0n;
  let lockRemaining = 0;
  const retained: SoloContribution[] = [];
  for (const entry of state.active[slot]) {
    const effect = entry.effect;
    switch (effect.StatusType) {
      case 1001:
      case 1002:
      case 1003:
        effect.StatusType -= 1000;
        effect.SkillEfficacyType = BigInt(effect.StatusType + 12);
        effect.MaxGrade = 20n;
        effect.LimitBreakMaxGrade = 30n;
        break;
      case 1004:
        lockRemaining = Math.max(lockRemaining, effect.RemainingCharts);
        continue;
      case 1005:
        effect.StatusType = 9;
        effect.SkillEfficacyType = 11n;
        effect.MaxGrade = 20n;
        effect.LimitBreakMaxGrade = 0n;
        break;
      case 1007: {
        effect.StatusType = 24;
        effect.SkillEfficacyType = 62n;
        effect.MaxGrade = 20n;
        effect.LimitBreakMaxGrade = 0n;
        const metadata = soloMechByStatus.get(effect.StatusType);
        if (metadata) {
          entry.unit1 = metadata.mech.unit1;
          entry.mech = metadata.mech;
        } else {
          entry.unit1 = 15n;
        }
        computeSoloStatusValue(effect, entry.unit1);
        break;
      }
      case 1008:
      case 1009:
        continue;
      default:
        retained.push(entry);
        continue;
    }
    entry.sourceCard = sourceCard;
    entry.sourceSkill = sourceSkill;
    retained.push(entry);
  }
  state.active[slot] = retained;
  if (lockRemaining) reduceSkillCooldowns(state.skills[slot], BigInt(lockRemaining));
  if (rate > 0n) invertGradeRestrictions(state, slot, restrictions, rate > 1000n ? 1000n : rate, sourceCard, sourceSkill);
}

function extendStatusDuration(effect: OpeningStatusEffect, extra: bigint): void {
  const remaining = BigInt(effect.RemainingCharts) + extra;
  if (remaining > maxInt32) throw invalid('status duration', 'extended remaining beat count exceeds int32');
  effect.RemainingCharts = Number(remaining);
}

function decreaseGrades(state: SoloLiveState, slot: number, amount: bigint): void {
  const entries = state.active[slot];
  const raw = rawStatusGrades(entries);
  const longest = new Map<number, SoloContribution>();
  for (const entry of entries) {
    const { StatusType, Grade, RemainingCharts } = entry.effect;
    if (Grade <= 0n || !state.master.StrengthSt.get(StatusType)) continue;
    const previous = longest.get(StatusType);
    if (!previous || RemainingCharts > previous.effect.RemainingCharts) longest.set(StatusType, entry);
  }
  const kept: SoloContribution[] = [];
  const debits: SoloContribution[] = [];
  for (const entry of entries) {
    const status = entry.effect.StatusType;
    const source = longest.get(status);
    if (source && (raw.get(status) ?? 0n) <= amount) continue;
    kept.push(entry);
    if (entry === source) {
      const debit = copyContribution(entry);
      debit.effect.Grade = -amount;
      debit.effect.Value = debit.effect.Value2 = 0n;
      debits.push(debit);
    }
  }
  state.active[slot] = kept.concat(debits);
}

function applyStatus(
  state: SoloLiveState, actor: number, sourceCard: number, sourceSkill: number, parsed: SoloParsedEfficacy, targets: number[],
): number[] {
  const { mech, efficacy } = parsed;
  const fromGrade = state.strengthModifiersFor(actor, 29n, mech.statusType);
  const fromCount = state.strengthModifiersFor(actor, 30n, mech.statusType);
  const affected = new Set<number>();
  for (const target of targets) {
    const initial = target - 1;
    const slot = state.master.WeaknessSt.get(mech.statusType) ? state.weaknessRecipient(actor, initial, mech.statusType) : initial;
    if (slot === undefined) continue;
    const effect = newOpeningStatusEffect({
      StatusType: mech.statusType, SkillEfficacyType: efficacy.Type,
      Grade: efficacy.Grade, MaxGrade: efficacy.MaxGrade, LimitBreakMaxGrade: efficacy.LimitBreakMaxGrade,
      RemainingCharts: parsed.duration,
    });
    const count = addStrengthModifier(fromCount, state.strengthModifiersFor(slot, 28n, mech.statusType));
    const grade = addStrengthModifier(fromGrade, state.strengthModifiersFor(slot, 27n, mech.statusType));
    extendStatusDuration(effect, count);
    if (grade > 0n && effect.Grade > 0n && mech.unit1 > 0n && mech.ampTarget === 0 && mech.capTarget === 0) {
      effect.Grade = addStrengthModifier(effect.Grade, grade);
    }
    computeSoloStatusValue(effect, mech.unit1);
    state.active[slot].push(newSoloContribution({ effect, unit1: mech.unit1, sourceCard, sourceSkill, mech, capDelta: parsed.amount }));
    state.reprojectCard(slot);
    affected.add(slot + 1);
  }
  return [...affected];
}

export function applySkillDetails(
  state: SoloLiveState, category: bigint, slot: number, skillIndex: number, level: TransitionSkillLevel,
  parsed: SoloParsedEfficacy[], ctx: SoloTriggerContext, fee: bigint, critical: boolean, draw: bigint, audience: bigint,
): [SoloDetailResult[], bigint, boolean] {
  return applySkillDetailsChecked(state, category, slot, skillIndex, level, parsed, ctx, fee, critical, draw, false, audience);
}

export function applySkillDetailsChecked(
  state: SoloLiveState, category: bigint, slot: number, skillIndex: number, level: TransitionSkillLevel,
  parsed: SoloParsedEfficacy[], ctx: SoloTriggerContext, fee: bigint, critical: boolean, draw: bigint, hasDraw: boolean,
  audience: bigint,
): [SoloDetailResult[], bigint, boolean] {
  return applySkillDetailsFull(state, category, slot, skillIndex, level, parsed, ctx, fee, critical, draw, hasDraw, undefined, audience);
}

export function applySkillDetailsFull(
  state: SoloLiveState, category: bigint, slot: number, skillIndex: number, level: TransitionSkillLevel,
  parsed: SoloParsedEfficacy[], context: SoloTriggerContext, fee: bigint, critical: boolean, draw: bigint, hasDraw: boolean,
  detailDraws: Map<number, bigint> | undefined, audience: bigint,
): [SoloDetailResult[], bigint, boolean] {
  validateDrawPermilValue(draw, hasDraw);
  validateDetailDrawPermilsForSkill(detailDraws, parsed);
  const ctx = { ...context };
  const consumed = new Set<number>();
  const results: SoloDetailResult[] = [];
  let total = 0n;
  let recovered = false;
  const startingCards = state.cards.map((card) => ({ ...card }));
  const startingEffects = state.active.map((entries) => entries.map(copyContribution));
  function atSkillStart<T>(read: () => T): T {
    const currentCards = state.cards, currentEffects = state.active;
    state.cards = startingCards;
    state.active = startingEffects;
    try {
      return read();
    } finally {
      state.cards = currentCards;
      state.active = currentEffects;
    }
  }
  const sourceCard = slot >= 0 ? slot + 1 : 999 + ctx.ActorTeam;
  const order: number[] = [];
  // Scoring details are applied first, with their original indices and relative order.
  for (const [i, entry] of parsed.entries()) if (entry.category === soloCatScore) order.push(i);
  for (const [i, entry] of parsed.entries()) if (entry.category !== soloCatScore) order.push(i);
  for (const i of order) {
    const entry = parsed[i];
    const index = i + 1;
    const triggerId = level.Details[i].TriggerID;
    if (triggerId) {
      const trigger = state.master.Triggers.get(triggerId);
      if (!trigger) throw invalid('SkillTrigger', 'missing detail trigger ' + triggerId);
      const [matched, slots] = atSkillStart(() => evaluateSoloTrigger(trigger, ctx, state, state.master));
      if (!matched) continue;
      ctx.TriggeredSlots = slots;
    }
    const result = newSoloDetailResult({
      EfficacyIndex: index, EfficacyType: entry.efficacy.Type, EffectiveChartCount: entry.duration,
    });
    results.push(result);
    if (entry.category === soloCatScore) {
      const ownDraw = detailDraws?.get(index);
      if (ownDraw !== undefined) consumed.add(index);
      const actual = state.drawPermilChecked(ownDraw ?? draw, ownDraw !== undefined || hasDraw);
      result.DrawPermil = actual;
      result.DrawGroup = `detail:${index}`;
      const [score, scale] = computeSkillDetailScoreWithScale(state, category, slot, level, entry, ctx, fee, critical, actual, audience);
      if (state.includeDrawSpectrum) {
        result.DrawScores = Array.from({ length: 101 }, (_, k) =>
          computeSkillDetailScore(state, category, slot, level, entry, ctx, fee, critical, BigInt(950 + k), audience));
        result.DrawBaseScale = scale;
      }
      result.Score = result.Value = score;
      total = BigInt.asIntN(64, total + score);
      state.cardScores[slot] = BigInt.asIntN(64, state.cardScores[slot] + score);
      const team = Math.floor(slot / 5);
      state.userScores[team] = BigInt.asIntN(64, state.userScores[team] + score);
      continue;
    }
    if (entry.category === soloCatOpponentNoop) {
      result.StatusType = entry.mech.statusType;
      if (entry.efficacy.Type !== 49n) result.Value = entry.amount;
      continue;
    }

    let targets = entry.hasTarget ? atSkillStart(() => selectSoloTargetSlots(entry.target, slot, ctx, state, ctx.TriggeredSlots)) : [];
    switch (entry.category) {
      case soloCatStaminaConsume:
      case soloCatCooldownIncrease:
      case soloCatEraseStatus:
      case soloCatEraseAllStrength:
        // Resolve every hit before the first erase can remove Cover.
        targets = targets.map(target => state.coverRecipient(target - 1) + 1);
    }
    result.TargetSlots = targets;
    switch (entry.category) {
      case soloCatStatus:
        result.StatusType = entry.mech.statusType;
        result.TargetSlots = applyStatus(state, slot, sourceCard, skillIndex, entry, targets);
        break;
      case soloCatFixedRecovery:
      case soloCatRatioRecovery:
        for (const target of targets) {
          const at = target - 1;
          let amount = entry.category === soloCatRatioRecovery ? entry.ratePermille * state.maxStamina[at] / 1000n : entry.amount;
          const weight = state.quest.StaminaRecoveryWeightPermil;
          if (weight > 0n && weight !== 1000n) amount = amount * weight / 1000n;
          result.Value = amount;
          result.TargetCardInfos.push({ TargetCardIndex: target, Value: amount });
          const after = state.cards[at].Stamina + amount;
          state.cards[at].Stamina = after > state.maxStamina[at] ? state.maxStamina[at] : after;
          if (amount > 0n) {
            recovered = true;
            const healed = state.chartRecoveredSlots[Math.floor(at / 5)];
            if (!healed.includes(target)) healed.push(target);
          }
        }
        break;
      case soloCatWeaknessRecovery:
      case soloCatEraseStatus:
      case soloCatEraseAllStrength:
        if (entry.category !== soloCatWeaknessRecovery) result.TargetSlots = [...new Set(targets)];
        for (const target of targets) {
          const at = target - 1;
          state.active[at] = state.active[at].filter(({ effect }) => {
            if (entry.category === soloCatWeaknessRecovery) return !state.master.WeaknessSt.get(effect.StatusType);
            if (entry.category === soloCatEraseAllStrength) return !state.master.StrengthSt.get(effect.StatusType);
            return effect.StatusType !== entry.fromStatus;
          });
          state.reprojectCard(at);
        }
        break;
      case soloCatWeaknessInversion:
        result.TargetSlots = [...new Set(targets)];
        for (const target of result.TargetSlots) {
          invertWeaknesses(state, target - 1, sourceCard, skillIndex);
          state.reprojectCard(target - 1);
        }
        break;
      case soloCatExtendDuration:
        result.Value = entry.amount;
        for (const target of targets) {
          for (const { effect } of state.active[target - 1]) {
            if (state.master.StrengthSt.get(effect.StatusType)) {
              extendStatusDuration(effect, entry.amount);
            }
          }
        }
        break;
      case soloCatIncreaseGrade:
      case soloCatDecreaseGrade:
        result.Value = entry.amount;
        if (entry.category === soloCatDecreaseGrade) result.TargetSlots = [...new Set(targets)];
        for (const target of targets) {
          if (entry.category === soloCatIncreaseGrade) increaseGrades(state, target - 1, entry.amount);
          else decreaseGrades(state, target - 1, entry.amount);
          state.reprojectCard(target - 1);
        }
        break;
      case soloCatCooldownReduce:
      case soloCatCooldownIncrease:
        result.TargetSlots = [...new Set(targets)];
        result.Value = entry.amount;
        for (const target of targets) {
          const skills = state.skills[target - 1];
          if (entry.category === soloCatCooldownReduce) {
            reduceSkillCooldowns(skills, entry.amount);
            continue;
          }
          for (const skill of skills) {
            if ((state.isBattle ? skill.status.CoolTime : skill.level.CoolTime) > 0n) skill.status.CoolTime += entry.amount;
          }
        }
        break;
      case soloCatLiveBonusCooldownReduce:
        result.Value = entry.amount;
        reduceSkillCooldowns(state.liveBonus[ctx.ActorTeam], entry.amount);
        break;
      case soloCatPassiveCooldownReset:
        for (const target of targets) {
          for (const skill of state.skills[target - 1]) if (skill.skill.CategoryType === 3n) skill.status.CoolTime = 0n;
        }
        break;
      case soloCatMigrateBeforeActive:
      case soloCatMigrateBeforeSpecial: {
        const held = entry.category === soloCatMigrateBeforeActive ? state.heldBeforeA : state.heldBeforeSP;
        for (const target of targets) {
          const at = target - 1;
          state.active[at] = state.active[at].filter((item) => {
            if (!state.master.StrengthSt.get(item.effect.StatusType)) return true;
            held[at].push({ ...item, sourceCard, sourceSkill: skillIndex });
            return false;
          });
          state.reprojectCard(at);
        }
        break;
      }
      case soloCatTransferStatus:
      case soloCatTransferAllStrength: {
        result.TargetSlots = [...new Set(targets)];
        if (targets.length === 0 || slot < 0) break;
        const moved: SoloContribution[] = [];
        state.active[slot] = state.active[slot].filter((item) => {
          const move = entry.category === soloCatTransferStatus
            ? item.effect.StatusType === entry.fromStatus : state.master.StrengthSt.get(item.effect.StatusType);
          if (!move) return true;
          moved.push({ ...item, sourceCard, sourceSkill: skillIndex });
          return false;
        });
        for (const target of targets) state.active[target - 1].push(...moved.map(copyContribution));
        state.reprojectCard(slot);
        for (const target of targets) if (target - 1 !== slot) state.reprojectCard(target - 1);
        break;
      }
      case soloCatStatusChange:
        for (const target of targets) {
          const metadata = soloMechByStatus.get(entry.toStatus);
          if (!metadata) throw invalid('SkillEfficacy', `unknown target status ${entry.toStatus} in status_effect_change`);
          const at = target - 1;
          for (const item of state.active[at]) {
            const effect = item.effect;
            if (effect.StatusType !== entry.fromStatus || entry.toStatus === 0) continue;
            effect.StatusType = entry.toStatus;
            effect.SkillEfficacyType = metadata.effType;
            item.unit1 = metadata.mech.unit1;
            item.mech = metadata.mech;
            effect.MaxGrade = metadata.mech.defaultMax > 0n ? metadata.mech.defaultMax : effect.MaxGrade || 20n;
            effect.LimitBreakMaxGrade = metadata.mech.defaultLimitBreak;
            item.sourceCard = slot + 1;
            item.sourceSkill = skillIndex;
            computeSoloStatusValue(effect, item.unit1);
          }
          state.reprojectCard(at);
        }
        break;
      case soloCatStaminaConsume: {
        const weight = state.quest.SkillStaminaWeightPermil;
        const step = entry.amount * (weight > 0n ? weight : 1000n) / 1000n;
        const drains = new Map<number, bigint>();
        for (const target of targets) {
          const at = target - 1;
          const cost = step * state.staminaConsumptionFactor(at) / 1000n;
          drains.set(target, (drains.get(target) ?? 0n) + cost);
          const after = state.cards[at].Stamina - cost;
          state.cards[at].Stamina = after < 0n ? 0n : after;
          if (cost > 0n) state.cumStaminaPaid[at] += cost;
        }
        result.TargetSlots = [...drains.keys()];
        result.TargetCardInfos = Array.from(drains, ([target, value]) => ({ TargetCardIndex: target, Value: value }));
        break;
      }
    }
    if (result.TargetCardInfos.length === 0) {
      result.TargetCardInfos = result.TargetSlots.map((target) => ({ TargetCardIndex: target, Value: result.Value }));
    }
  }
  if (detailDraws) {
    for (const index of detailDraws.keys()) {
      if (!consumed.has(index)) throw invalid('Decision', `detail_draw_permilles efficacy_index ${index} did not trigger/score on skill`);
    }
  }
  return [results, total, recovered];
}
