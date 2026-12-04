// The mutable execution state shared by a solo Live and both sides of a battle.
import type {
  OpeningStatusEffect, ProvidedInitialLiveSkill, SoloCardInput, SoloCardSnapshot,
  SoloContribution, SoloMasterTables, SoloQuest, SoloSkillRuntime, SoloTriggerContext,
  TransitionMusicChart, TransitionSkillLevel,
} from './records.ts';
import { newSoloCardSnapshot, newSoloTriggerContext } from './records.ts';
import { computeSoloStatusValue, parseEfficacyForLive, resolveLiveBonusSkills } from './master.ts';
import { validateSoloTrigger } from './targets.ts';
import { invalid, unsupported } from './masterErrors.ts';
import { comboScoreFactorWithUp, GoRand } from './scoreMath.ts';
import { computeAudienceCandidate, maxInt64 } from './parameters.ts';

const max = (a: bigint, b: bigint) => a > b ? a : b;
const min = (a: bigint, b: bigint) => a < b ? a : b;

export function ceilGradePermille(maximum: bigint, rate: bigint): bigint {
  return (maximum * rate + 999n) / 1000n;
}

export function addStrengthModifier(base: bigint, bonus: bigint): bigint {
  return min(base + bonus, maxInt64);
}

// Reductions are tied to a grant's lifetime and apply to the sum before any display cap.
export function rawStatusGrades(entries: SoloContribution[]): Map<number, bigint> {
  const grades = new Map<number, bigint>();
  for (const { effect } of entries) {
    if (effect.Grade > 0n) {
      grades.set(effect.StatusType, addStrengthModifier(grades.get(effect.StatusType) ?? 0n, effect.Grade));
    }
  }
  for (const { effect } of entries) {
    if (effect.Grade < 0n) grades.set(effect.StatusType, max(0n, (grades.get(effect.StatusType) ?? 0n) + effect.Grade));
  }
  return grades;
}

// Cap releases use raw grants before either status is restricted.
export function capReleaseGrades(entries: SoloContribution[], grades: Map<number, bigint>): Map<number, bigint> {
  const sources = new Map<number, { target: number; maxGrade: bigint }>();
  for (const { effect, mech } of entries) {
    if (!mech.capTarget) continue;
    const previous = sources.get(effect.StatusType);
    sources.set(effect.StatusType, { target: mech.capTarget, maxGrade: max(previous?.maxGrade ?? 0n, effect.MaxGrade) });
  }
  const releases = new Map<number, bigint>();
  for (const [status, source] of sources) {
    const raw = grades.get(status) ?? 0n;
    const grade = source.maxGrade > 0n ? min(raw, source.maxGrade) : raw;
    releases.set(source.target, addStrengthModifier(releases.get(source.target) ?? 0n, grade));
  }
  return releases;
}

export function releasedGradeCap(effect: OpeningStatusEffect, extra: bigint): bigint {
  if (extra > 0n && effect.LimitBreakMaxGrade > effect.MaxGrade) {
    return min(addStrengthModifier(effect.MaxGrade, extra), effect.LimitBreakMaxGrade);
  }
  return effect.MaxGrade;
}

export function resolveCardAudiences(role: string, seats: bigint[], explicit: boolean): bigint[] {
  if (seats.some(seat => seat < 0n)) throw invalid(role, 'negative card_audiences entry');
  return explicit || seats.some(seat => seat !== 0n) ? [...seats] : [];
}

export function validateDrawPermilValue(draw: bigint, hasExplicit: boolean): void {
  if ((hasExplicit || draw !== 0n) && (draw < 950n || draw > 1050n)) {
    throw invalid('Decision', `draw_permille ${draw} out of [950, 1050]`);
  }
}

function compileSkillRuntimes(
  provided: ProvidedInitialLiveSkill[], master: SoloMasterTables, isBattle: boolean,
): SoloSkillRuntime[] {
  const seen = new Set<number>();
  return provided.map(input => {
    if (input.RewrittenEfficacyIDs.length || input.LiveAbilityID || input.LiveAbilityLevel !== 0n ||
        ![0, 1, 2].includes(input.PossessionType)) {
      const source = `possession=${input.PossessionType}, liveAbility=${JSON.stringify(input.LiveAbilityID)}/${input.LiveAbilityLevel}`;
      throw unsupported('SkillRewrite', `rewritten efficacies or card LiveAbility source on ${input.SkillID} (${source}, rewrites=[${input.RewrittenEfficacyIDs.join(' ')}]) are unsupported`);
    }
    const status = { ...input.Status };
    if (status.SkillIndex < 0 || status.CoolTime < 0n || status.RemainCount < 0n) {
      throw invalid('SkillStatus', `negative skill status values on ${input.SkillID}`);
    }
    const skill = master.Skills.get(input.SkillID);
    if (!skill) throw invalid('Skill', `missing skill ${input.SkillID}`);
    const level = skill.Levels.find(row => row.Level === input.SkillLevel);
    if (!level) throw invalid('SkillLevel', `missing level ${input.SkillLevel} for ${skill.ID}`);
    function checkTrigger(id: string, isDetail = false) {
      if (!id) return;
      const trigger = master.Triggers.get(id);
      if (!trigger) throw invalid('SkillTrigger', `missing ${isDetail ? 'detail ' : ''}trigger ${id} on skill ${input.SkillID}`);
      validateSoloTrigger(trigger, master);
    }
    checkTrigger(level.TriggerID);
    const parsed = level.Details.map(detail => {
      checkTrigger(detail.TriggerID, true);
      const efficacy = master.Efficacies.get(detail.EfficacyID);
      if (!efficacy) throw invalid('SkillEfficacy', `missing ${detail.EfficacyID}`);
      return parseEfficacyForLive(efficacy, master, isBattle);
    });
    if (status.SkillIndex === 0) status.SkillIndex = 1;
    if (seen.has(status.SkillIndex)) {
      throw invalid('SkillStatus', `duplicate skillIndex ${status.SkillIndex} for skill ${skill.ID}`);
    }
    seen.add(status.SkillIndex);
    if (level.LimitCount > 0n && status.RemainCount === 0n && input.Status.SkillIndex === 0) {
      status.RemainCount = level.LimitCount;
    }
    return { input, skill, level, status, parsed };
  });
}

export class SoloState {
  readonly isBattle: boolean;
  readonly master: SoloMasterTables;
  readonly quest: SoloQuest;
  readonly moodType: bigint;
  cards: SoloCardInput[];
  readonly baseAttr: bigint[][];
  readonly maxStamina: bigint[];
  readonly lanes: bigint[];
  readonly charIDs: string[];
  readonly roles: bigint[];
  readonly innateAttrs: number[];
  readonly skills: SoloSkillRuntime[][];
  readonly liveBonus: SoloSkillRuntime[][] = [[], []];
  active: SoloContribution[][];
  readonly heldBeforeA: SoloContribution[][];
  readonly heldBeforeSP: SoloContribution[][];
  cardAudiences: bigint[] = [];
  private battleScoreSeats?: bigint[];
  private battleScoreAudienceTotal = 0n;
  cardCandidates: bigint[] = [];
  fanEngagePermil = [0n, 0n];
  combos = [0n, 0n];
  userScores = [0n, 0n];
  readonly cardScores: bigint[];
  readonly actCounts: bigint[];
  readonly cumStaminaPaid: bigint[];
  chartRecoveredSlots: number[][] = [[], []];
  criticalThreshold = 0n;
  includeDrawSpectrum = false;
  readonly rng: GoRand;

  constructor(master: SoloMasterTables, quest: SoloQuest, mood: bigint, cards: SoloCardInput[], battle: boolean, seed: bigint) {
    this.master = master;
    this.quest = quest;
    this.moodType = mood || quest.MoodType;
    if (this.moodType < 0n || this.moodType > 8n) throw invalid('MoodType', `unknown ${mood === 0n ? 'quest ' : ''}MoodType ${this.moodType}`);
    this.isBattle = battle;
    this.rng = new GoRand(seed);
    this.lanes = [quest.Position1AttributeType, quest.Position2AttributeType, quest.Position3AttributeType,
      quest.Position4AttributeType, quest.Position5AttributeType];
    this.cards = cards.map((card, slot) => {
      if (battle && card.ScoreAudienceCandidate !== undefined && card.ScoreAudienceCandidate < 0n) {
        throw invalid('BattleLiveInput', 'negative score_audience_candidate');
      }
      for (const modifier of card.StrengthModifiers) {
        if (modifier.EffectType < 27n || modifier.EffectType > 30n || modifier.Value < 0n || modifier.StatusEffectType <= 0) {
          const fields = `EffectType:${modifier.EffectType} StatusEffectType:${modifier.StatusEffectType} Value:${modifier.Value}`;
          throw invalid('PhotoAbility', `invalid StrengthModifier on card ${slot + 1}: {${fields}}`);
        }
        if (!master.StrengthSt.get(modifier.StatusEffectType) || master.WeaknessSt.get(modifier.StatusEffectType)) {
          throw unsupported('PhotoAbility', `PhotoAbility ${modifier.EffectType} requires ordinary Strength status, got ${modifier.StatusEffectType}`);
        }
      }
      // Attribute and stamina changes belong to this match, including on retry.
      return { ...card };
    });
    this.baseAttr = cards.map(card => [card.Dance, card.Vocal, card.Visual]);
    this.maxStamina = cards.map(card => card.MaxStamina > 0n ? card.MaxStamina : card.Stamina);
    this.charIDs = cards.map(card => card.CharacterID);
    this.roles = cards.map(card => card.RoleType);
    this.innateAttrs = cards.map(card => card.InnateAttribute);
    this.skills = cards.map(card => compileSkillRuntimes(card.Skills, master, battle));
    this.active = cards.map(() => []);
    this.heldBeforeA = cards.map(() => []);
    this.heldBeforeSP = cards.map(() => []);
    this.cardScores = cards.map(() => 0n);
    this.actCounts = cards.map(() => 0n);
    this.cumStaminaPaid = cards.map(() => 0n);
  }

  initLiveBonusTeam(team: number, provided: ProvidedInitialLiveSkill[], groupID: string): void {
    const skills = provided.length === 0 && groupID ? resolveLiveBonusSkills(groupID, this.master) : provided;
    if (skills.length) this.liveBonus[team] = compileSkillRuntimes(skills, this.master, this.isBattle);
  }

  characterAdvantageFactor(slot: number): bigint {
    const row = this.master.CharacterAdv.get(this.quest.CharacterAdvantageID);
    if (!this.quest.CharacterAdvantageID || !row || row.AdvantagePermil <= 0n) return 1000n;
    const id = this.charIDs[slot];
    const inGroup = row.CharacterGroupID && this.master.CharacterGroups.get(row.CharacterGroupID)?.get(id);
    return row.CharacterIDs.includes(id) || inGroup ? row.AdvantagePermil : 1000n;
  }

  wakeHeldForChart(chartType: bigint, mainSlot: number): void {
    if ((chartType !== 2n && chartType !== 3n) || mainSlot < 0 || mainSlot >= this.cards.length) return;
    const held = chartType === 2n ? this.heldBeforeA : this.heldBeforeSP;
    if (!held[mainSlot].length) return;
    this.active[mainSlot].push(...held[mainSlot]);
    held[mainSlot] = [];
    this.reprojectCard(mainSlot);
  }

  triggerContext(phase: string, effIdx: number, chartType: bigint, mainSlot: number, mainCrit: boolean,
                 teamCrit: boolean[], teamRec: boolean[]): SoloTriggerContext {
    return newSoloTriggerContext({
      Phase: phase, ChartIndex: effIdx, ChartType: chartType, MainActorSlot: mainSlot, MainCritical: mainCrit,
      TeamCritical: [...teamCrit], TeamRecovered: [...teamRec], RecoveredSlots: this.chartRecoveredSlots.map(s => [...s]),
      AnyCriticalOnChart: teamCrit[0], AnyRecoveredOnChart: teamRec[0],
      DeckCharacterIDs: this.charIDs, DeckCharacterRoles: this.roles, DeckInnateAttrs: this.innateAttrs,
      Lanes: this.lanes, FanEngagePermille: this.fanEngagePermil, MoodType: this.moodType, MusicID: this.quest.MusicID,
    });
  }

  snapshotCard(slot: number): SoloCardSnapshot {
    const { Vocal, Dance, Visual, Stamina } = this.cards[slot];
    return newSoloCardSnapshot({
      CardIndex: slot + 1, Vocal, Dance, Visual, Stamina,
      SkillStatuses: this.skills[slot].map(skill => ({ ...skill.status })), Effects: this.projectEffects(slot),
    });
  }

  snapshotAllCards(): SoloCardSnapshot[] {
    return this.cards.map((_, slot) => this.snapshotCard(slot));
  }

  chartAttributeType(row: TransitionMusicChart): bigint {
    return row.Type === 1n ? 0n : this.lanes[Number(row.Position) - 1] ?? 0n;
  }

  hasProjectedStatus(slot: number, statusType: number): boolean {
    return statusType !== 0 && this.active[slot].some(({ effect }) =>
      effect.StatusType === statusType && effect.RemainingCharts > 0);
  }

  hasAnyStatusInSet(slot: number, set: Map<number, boolean>): boolean {
    return this.active[slot].some(({ effect }) => set.get(effect.StatusType) && effect.RemainingCharts > 0);
  }

  projectedStatusGrade(slot: number, statusType: number): bigint {
    return this.projectEffects(slot).find(effect => effect.StatusType === statusType)?.Grade ?? 0n;
  }

  projectedStatusValue(slot: number, statusType: number): bigint {
    return this.projectEffects(slot).find(effect => effect.StatusType === statusType)?.Value ?? 0n;
  }

  projectEffects(slot: number): OpeningStatusEffect[] {
    const entries = this.active[slot];
    if (entries.length === 0) return [];
    const current = rawStatusGrades(entries);
    const releases = capReleaseGrades(entries, current);
    const rows = new Map<number, OpeningStatusEffect>();
    const units = new Map<number, bigint>();
    for (const { effect, unit1, sourceCard, sourceSkill } of entries) {
      const st = effect.StatusType;
      // The first grant supplies the displayed duration. Each contributing source keeps its own expiry.
      let row = rows.get(st);
      if (!row) {
        row = { ...effect, StatusReasons: [] };
        rows.set(st, row);
        units.set(st, unit1);
      } else {
        row.LimitBreakMaxGrade = max(row.LimitBreakMaxGrade, effect.LimitBreakMaxGrade);
      }
      row.StatusReasons.push({ CardIndex: sourceCard, SkillIndex: sourceSkill });
    }
    for (const [st, row] of rows) {
      const cap = releasedGradeCap(row, releases.get(st) ?? 0n);
      row.Grade = current.get(st) ?? 0n;
      if (cap > 0n) row.Grade = min(row.Grade, cap);
      computeSoloStatusValue(row, units.get(st)!);
    }

    const strengthLimit = this.isBattle ? rows.get(1008)?.Value ?? 0n : 0n;
    if (strengthLimit > 0n) {
      for (const [st, row] of rows) {
        if (!this.master.StrengthSt.get(st) || row.MaxGrade <= 0n) continue;
        const maximum = releasedGradeCap(row, releases.get(st) ?? 0n);
        row.Grade = min(row.Grade, ceilGradePermille(maximum, 1000n - min(1000n, strengthLimit)));
        computeSoloStatusValue(row, units.get(st)!);
      }
    }
    const amplifiers = new Map<number, number>();
    for (const { effect, mech } of entries) if (mech.ampTarget) amplifiers.set(effect.StatusType, mech.ampTarget);
    for (const [st, amplifier] of rows) {
      const target = rows.get(amplifiers.get(st) ?? 0);
      if (target && amplifier !== target && amplifiers.has(st)) {
        target.Value += amplifier.Value;
        target.Value2 += amplifier.Value2;
      }
    }
    return [...rows.values()];
  }

  reprojectCard(slot: number): void {
    const byType = new Map(this.projectEffects(slot).map(e => [e.StatusType, e.Value]));
    const adjusted = this.baseAttr[slot].map((base, attr) => {
      const up = byType.get(attr + 1) ?? 0n;
      const down = byType.get(attr + 1001) ?? 0n;
      const boost = byType.get([19, 18, 20][attr]) ?? 0n;
      return base * max(0n, 1000n + up - down + boost) / 1000n;
    });
    [this.cards[slot].Dance, this.cards[slot].Vocal, this.cards[slot].Visual] = adjusted;
  }

  staminaConsumptionFactor(slot: number): bigint {
    let factor = 1000n;
    for (const effect of this.projectEffects(slot)) {
      switch (effect.StatusType) {
        case 9: factor -= effect.Value; break;
        case 1005: factor += effect.Value; break;
        case 18: case 19: case 20: factor += effect.Value2; break;
      }
    }
    return max(0n, factor);
  }

  staminaFee(slot: number, level: TransitionSkillLevel): bigint {
    let base = level.Stamina;
    if (level.StaminaPermille > 0n) base += level.StaminaPermille * this.maxStamina[slot] / 1000n;
    if (base <= 0n) return 0n;
    const weight = this.quest.SkillStaminaWeightPermil > 0n ? this.quest.SkillStaminaWeightPermil : 1000n;
    return (base * weight / 1000n) * this.staminaConsumptionFactor(slot) / 1000n;
  }

  checkProbability(prob: bigint, slot: number, explicit?: boolean): boolean {
    if (explicit !== undefined) return explicit;
    if (prob >= 1000n) return true;
    const rate = prob * (1000n + this.projectedStatusValue(slot, 13)) / 1000n;
    return BigInt(this.rng.intn(1000)) < rate;
  }

  checkMainSkillProbability(slot: number, prob: bigint, totalAud: bigint, explicit?: boolean): boolean {
    if (explicit !== undefined) return explicit;
    if (this.quest.MentalThreshold <= 0n) return this.checkProbability(prob, slot);
    const pressure = this.master.QuestPressures.get(this.quest.QuestPressureID);
    let den = this.quest.MentalThreshold * (this.quest.QuestPressureID && pressure && pressure > 0n ? pressure : 1000n);
    let num = this.cards[slot].Mental * 1000000000n;
    if (totalAud > 0n && totalAud < this.quest.MaxCapacity) {
      num *= totalAud;
      den *= this.quest.MaxCapacity;
    }
    let ppm = num / den + this.projectedStatusValue(slot, 13) * 1000n;
    if (prob < 1000n) ppm = ppm * prob / 1000n;
    return ppm >= 1000000n || (ppm > 0n && this.rng.int63n(1000000n) < ppm);
  }

  checkCritical(slot: number, explicit?: boolean): boolean {
    if (explicit !== undefined) return explicit;
    const up = this.projectedStatusValue(slot, 7);
    const threshold = this.criticalThreshold > 0n ? this.criticalThreshold : min(this.quest.MentalThreshold, 3150n);
    const technique = this.cards[slot].Technique;
    if (threshold > 0n) {
      const den = 20000n * threshold;
      const num = min(max(0n, technique * 1000n), den / 2n) + up * 20n * threshold;
      if (num >= den) return true;
      if (num <= 0n) return false;
      return den <= 9223372036854775807n ? this.rng.int63n(den) < num :
        this.rng.int63n(1000000000n) < num * 1000000000n / den;
    }
    const prob = min(500n, max(0n, technique / 50n)) + up;
    return prob >= 1000n || (prob > 0n && BigInt(this.rng.intn(1000)) < prob);
  }

  drawPermilChecked(draw: bigint, explicit: boolean): bigint {
    validateDrawPermilValue(draw, explicit);
    if (explicit || draw !== 0n) return draw;
    return BigInt(950 + Math.trunc((this.rng.intn(200) + 1) / 2));
  }

  seatAudience(slot: number, totalAud: bigint): bigint {
    return this.cardAudiences[slot] ?? (this.cards.length ? totalAud / BigInt(this.cards.length) : 0n);
  }

  initBattleScoreSeats(totalAudience: bigint): void {
    const capacity = this.quest.MaxCapacity;
    if (capacity <= 0n) return;
    const quota = capacity / BigInt(this.cards.length);
    const setting = this.master.Setting;
    const weights = [setting.LiveLightFanAmountWeightPermil, setting.LiveMiddleFanAmountWeightPermil,
      setting.LiveHeavyFanAmountWeightPermil] as const;
    const haveWeights = weights.some(weight => weight !== 0n);
    let useSeats = this.cardAudiences.length > 0 || totalAudience > capacity;
    const seats = this.cards.map((card, index) => {
      let candidate = card.ScoreAudienceCandidate;
      if (candidate === undefined && haveWeights && (card.LightFans || card.MiddleFans || card.HeavyFans)) {
        candidate = computeAudienceCandidate(card.LightFans, card.MiddleFans, card.HeavyFans,
          ...weights, setting.LiveMinimumGuaranteedAudienceAmount);
      }
      if (candidate !== undefined) useSeats = true;
      return min(candidate ?? this.seatAudience(index, totalAudience), quota);
    });
    if (useSeats) {
      this.battleScoreSeats = seats;
      this.battleScoreAudienceTotal = seats.reduce((sum, seat) => sum + seat, 0n);
    }
  }

  audienceWeightsAndDirectBonus(slot: number, totalAud: bigint, scoreSeats?: bigint[]): [bigint[], bigint, bigint] {
    let sum = 0n;
    let direct = 0n;
    const weights = this.cards.map((_, j) => {
      let rate = 1000n;
      for (const effect of this.projectEffects(j)) {
        if (effect.StatusType === 11) {
          rate += effect.Value;
          if (j === slot) direct += effect.Value2;
        } else if (effect.StatusType === 1006) {
          rate -= effect.Value;
          if (j !== slot) direct += effect.Value2;
        }
      }
      const weight = max(0n, (scoreSeats?.[j] ?? this.seatAudience(j, totalAud)) * rate);
      sum += weight;
      return weight;
    });
    return [weights, sum, direct];
  }

  audienceFactor(slot: number, totalAud: bigint): [bigint, bigint] {
    if (this.battleScoreSeats) totalAud = this.battleScoreAudienceTotal;
    const [weights, sum, direct] = this.audienceWeightsAndDirectBonus(slot, totalAud, this.battleScoreSeats);
    const seat = max(0n, totalAud > 0n && sum > 0n && sum !== totalAud * 1000n ?
      (weights[slot] * totalAud + sum - 1n) / sum : weights[slot] / 1000n);
    let best = 1000n;
    let lower = -1n;
    for (const row of this.master.AudienceAdv) {
      if (row.ID === this.quest.AudienceAdvantageID && row.AudienceAmount <= seat && row.AudienceAmount > lower) {
        best = row.AdvantagePermille;
        lower = row.AudienceAmount;
      }
    }
    return [best, direct];
  }

  comboFactor(slot: number): bigint {
    const id = this.master.Musics.get(this.quest.MusicID)?.ComboAdvantageID ?? '';
    const combo = this.combos[Math.trunc(slot / 5)];
    let factor = 1000n;
    let lower = -1n;
    for (const row of this.master.ComboAdvantages) {
      if ((!id || row.ID === id) && row.ComboCount <= combo && row.ComboCount > lower) {
        factor = row.AdvantagePermille;
        lower = row.ComboCount;
      }
    }
    const up = this.projectedStatusValue(slot, 16);
    return up > 0n ? comboScoreFactorWithUp(factor, up) : factor;
  }

  skillCooldownDuration(slot: number, skill: SoloSkillRuntime): bigint {
    if (slot < 0 || slot >= this.cards.length || skill.status.SkillIndex < 1 || skill.status.SkillIndex > 3) {
      return skill.level.CoolTime;
    }
    return max(0n, skill.level.CoolTime - this.cards[slot].SkillCoolTimeReduction[skill.status.SkillIndex - 1]);
  }

  strengthModifiersFor(slot: number, effectType: bigint, statusType: number): bigint {
    let sum = 0n;
    for (const mod of this.cards[slot]?.StrengthModifiers ?? []) {
      if (mod.EffectType === effectType && mod.StatusEffectType === statusType) sum = addStrengthModifier(sum, mod.Value);
    }
    return sum;
  }

  coverRecipient(target: number): number {
    const base = Math.floor(target / 5) * 5;
    // Card indexes run from the center out, with the inner left lane first.
    for (let ally = base; ally < base + 5; ally++) {
      if (ally !== target && this.hasProjectedStatus(ally, 26)) return ally;
    }
    return target;
  }

  weaknessRecipient(caster: number, target: number, statusType: number): number | undefined {
    if (this.master.WeaknessDownSt.get(statusType) && caster >= 0 && Math.floor(caster / 5) !== Math.floor(target / 5)
        && this.projectedStatusValue(target, 56) > 0n) return caster;
    const recipient = this.coverRecipient(target);
    const guard = this.projectedStatusValue(recipient, 15);
    if (guard >= 1000n || (guard > 0n && BigInt(this.rng.intn(1000)) < guard)) return undefined;
    return recipient;
  }

  tickEndOfChart(): boolean[] {
    const recovered = [false, false];
    for (let slot = 0; slot < this.cards.length; slot++) {
      let recovery = 0n;
      let drain = 0n;
      for (const effect of this.projectEffects(slot)) {
        if (effect.Value <= 0n) continue;
        if (effect.StatusType === 24) recovery += effect.Value;
        if (effect.StatusType === 1007) {
          const weight = this.quest.SkillStaminaWeightPermil > 0n ? this.quest.SkillStaminaWeightPermil : 1000n;
          drain += (effect.Value * weight / 1000n) * this.staminaConsumptionFactor(slot) / 1000n;
        }
      }
      const team = Math.trunc(slot / 5);
      if (recovery > 0n) {
        recovered[team] = true;
        if (!this.chartRecoveredSlots[team].includes(slot + 1)) this.chartRecoveredSlots[team].push(slot + 1);
      }
      this.cumStaminaPaid[slot] += drain;
      if (recovery > 0n || drain > 0n) {
        this.cards[slot].Stamina = max(0n, min(this.maxStamina[slot], this.cards[slot].Stamina + recovery - drain));
      }
      for (const skill of this.skills[slot]) if (skill.status.CoolTime > 0n) skill.status.CoolTime--;
      let grantExpired = false;
      let debitRemains = false;
      const surviving = this.active[slot].filter(({ effect }) => {
        if (effect.RemainingCharts > 0) effect.RemainingCharts--;
        if (effect.RemainingCharts > 0) {
          if (effect.Grade < 0n) debitRemains = true;
          return true;
        }
        if (effect.Grade > 0n) grantExpired = true;
        return false;
      });
      this.active[slot] = surviving;
      if (grantExpired && debitRemains) {
        const grades = rawStatusGrades(surviving);
        this.active[slot] = surviving.filter(({ effect }) => effect.Grade === 0n || (grades.get(effect.StatusType) ?? 0n) > 0n);
      }
      this.reprojectCard(slot);
    }
    for (const team of this.liveBonus) {
      for (const skill of team) if (skill.status.CoolTime > 0n) skill.status.CoolTime--;
    }
    return recovered;
  }
}
