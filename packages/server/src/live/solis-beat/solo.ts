// Solo Live and the chart actions shared with Battle Live.
import { SkillFailureType } from '../enums.ts';
import { invalid, unsupported } from './masterErrors.ts';
import type {
  BattleChartDecision, BattleSkillFailure, CardDefinition, DeckAttributes, PlainSkillDetailTrigger,
  ProvidedInitialLiveSkill, SoloBeatResult, SoloCardInput, SoloChartDecision, SoloLiveInput,
  SoloLiveResult, SoloMasterTables, SoloParsedEfficacy, SoloQuest, SoloSkillResult, SoloSkillRuntime,
  SoloTriggerContext, TransitionMusicChart,
} from './records.ts';
import {
  newBattleSkillFailure, newOpeningEfficacy, newSoloBeatResult, newSoloCardInput, newSoloChartResult,
  newSoloLiveResult, newSoloParsedEfficacy, newSoloSkillResult,
} from './records.ts';
import { derivePrestartBeatRatePermille, soloCatScore } from './master.ts';
import { evaluateSoloTrigger } from './targets.ts';
import { applySkillDetailsFull, computeSkillDetailScore } from './detail.ts';
import { floorPermilleProductWithFlat } from './scoreMath.ts';
import { resolveCardAudiences, SoloState, validateDrawPermilValue } from './soloState.ts';

export { resolveCardAudiences, validateDrawPermilValue };

export const soloTrigFilterAll = 0;
export const soloTrigFilterExcludeBeforeCrit = 1;
export const soloTrigFilterOnlyBeforeCrit = 2;

export function buildSoloCardInputs(
  attrs: DeckAttributes, skills: ProvidedInitialLiveSkill[][], master: SoloMasterTables,
  cards: Map<string, CardDefinition>, roles: bigint[],
): SoloCardInput[] {
  if (attrs.Cards.length !== 5) throw invalid('DeckAttributes', 'expected 5 cards');
  const out = Array.from({ length: 5 }, () => newSoloCardInput());
  for (const card of attrs.Cards) {
    const slot = Number(card.Position) - 1;
    if (slot < 0 || slot >= 5) throw invalid('DeckAttributes', 'card position out of 1..5');
    const def = cards.get(card.CardID);
    if (!def) throw invalid('Card', 'missing card ' + card.CardID);
    const ratios = [def.DanceRatioPermille, def.VocalRatioPermille, def.VisualRatioPermille];
    out[slot] = newSoloCardInput({
      CardIndex: slot + 1, CardID: card.CardID, CharacterID: def.CharacterID, RoleType: roles[slot] || def.Type,
      InnateAttribute: ratios.findIndex((v, i) => v > ratios[(i + 1) % 3] && v > ratios[(i + 2) % 3]),
      ...card.Parameters, MaxStamina: card.Parameters.Stamina, Skills: skills[slot],
    });
  }
  for (const effect of attrs.NonParameterEffects) {
    if (!effect.ConditionSatisfied) continue;
    if (effect.MoodType !== 0n) throw unsupported('NonParameterEffect', `MoodType ${effect.MoodType} on NonParameterEffect ${effect.SourceID} is unsupported`);
    const type = effect.EffectType;
    if (type === 13n) continue; // Passive grants are already in the supplied skill list.
    if (type >= 27n && type <= 30n) {
      if (effect.SourcePosition === undefined || effect.TargetPositions.length !== 1 ||
          effect.TargetPositions[0] !== effect.SourcePosition) {
        throw unsupported('PhotoAbility', `non-self target on PhotoAbility ${type} (${effect.SourceID}) is unsupported`);
      }
      const card = out[Number(effect.SourcePosition) - 1];
      if (!card) throw invalid('PhotoAbility', 'source position out of 1..5 on ' + effect.SourceID);
      if (effect.StatusEffectType <= 0n) throw invalid('PhotoAbility', `missing statusEffectType on PhotoAbility ${type} (${effect.SourceID})`);
      const st = Number(effect.StatusEffectType);
      if (master.StrengthSt.size && (!master.StrengthSt.get(st) || master.WeaknessSt.get(st))) {
        throw unsupported('PhotoAbility', `PhotoAbility ${type} requires Strength status, got ${st}`);
      }
      if (effect.Value < 0n) throw invalid('PhotoAbility', 'negative PhotoAbility value on ' + effect.SourceID);
      if (effect.Value > 0n) card.StrengthModifiers.push({ EffectType: type, StatusEffectType: st, Value: effect.Value });
      continue;
    }
    for (const pos of effect.TargetPositions) {
      const card = out[Number(pos) - 1];
      if (!card) throw invalid('NonParameterEffect', `target position ${pos} out of 1..5 on ${effect.SourceID}`);
      switch (type) {
        case 17n: card.StaticFlatBeatAdd += effect.Value; break;
        case 18n: card.StaticBeatBonus += effect.Value; break;
        case 19n: card.StaticFlatAAdd += effect.Value; break;
        case 20n: card.StaticABonus += effect.Value; break;
        case 21n: card.StaticFlatSPAdd += effect.Value; break;
        case 22n: card.StaticSPBonus += effect.Value; break;
        case 23n: card.StaticCritBonus += effect.Value; break;
        case 24n: throw unsupported('NonParameterEffect', 'AudienceAmountUp (effectType 24) is unsupported on ' + effect.SourceID);
        case 31n: case 32n: case 33n: card.SkillCoolTimeReduction[Number(type - 31n)] += effect.Value; break;
        default: throw unsupported('NonParameterEffect', `unsupported NonParameterEffect type ${type} (${effect.SourceID})`);
      }
    }
  }
  return out;
}

export function validateQuestRules(quest: SoloQuest, master: SoloMasterTables): void {
  if (quest.CharacterAdvantageID) {
    const row = master.CharacterAdv.get(quest.CharacterAdvantageID);
    if (!row) throw invalid('QuestCharacterAdvantage', 'missing QuestCharacterAdvantage ' + quest.CharacterAdvantageID);
    if (row.CharacterGroupID && !master.CharacterGroups.has(row.CharacterGroupID)) {
      throw invalid('QuestCharacterAdvantage', `missing CharacterGroup ${row.CharacterGroupID} for ${quest.CharacterAdvantageID}`);
    }
    if (row.AdvantagePermil <= 0n) throw invalid('QuestCharacterAdvantage', 'non-positive advantagePermil for ' + quest.CharacterAdvantageID);
  }
  if (quest.QuestPressureID) {
    const weight = master.QuestPressures.get(quest.QuestPressureID);
    if (weight === undefined) throw invalid('QuestPressure', `missing QuestPressure ${quest.QuestPressureID} for quest ${quest.ID}`);
    if (weight <= 0n) throw invalid('QuestPressure', `non-positive weightPermil for QuestPressure ${quest.QuestPressureID} on quest ${quest.ID}`);
  }
}

export function validateOrderedCharts(charts: TransitionMusicChart[]): void {
  if (!charts.length) throw invalid('MusicChartPattern', 'empty MusicChartPattern');
  const numbers = new Set<bigint>();
  let active = 0;
  for (const row of charts) {
    if (numbers.has(row.Number)) throw invalid('MusicChartPattern', 'duplicate chart number ' + row.Number);
    numbers.add(row.Number);
    switch (row.Type) {
      case 0n: continue;
      case 1n: break;
      case 2n: case 3n:
        if (row.Position < 1n || row.Position > 5n) {
          throw invalid('MusicChartPattern', `chart ${row.Number} type ${row.Type} has invalid position ${row.Position}`);
        }
        break;
      default: throw unsupported('MusicChartPattern', `unsupported MusicChartPattern.type ${row.Type} on chart ${row.Number}`);
    }
    active++;
  }
  if (!active) throw invalid('MusicChartPattern', 'MusicChartPattern has no active charts');
}

function validateDetailDrawPermils(draws: Map<number, bigint> | undefined): void {
  if (!draws) return;
  for (const [index, draw] of draws) {
    if (index < 1) throw invalid('Decision', `detail_draw_permilles efficacy_index ${index} must be >= 1`);
    validateDrawPermilValue(draw, true);
  }
}

export function validateDetailDrawPermilsForSkill(draws: Map<number, bigint> | undefined, parsed: SoloParsedEfficacy[]): void {
  validateDetailDrawPermils(draws);
  if (!draws) return;
  for (const index of draws.keys()) {
    if (index > parsed.length) throw invalid('Decision', `detail_draw_permilles efficacy_index ${index} out of range 1..${parsed.length}`);
    if (parsed[index - 1].category !== soloCatScore) throw invalid('Decision', `detail_draw_permilles efficacy_index ${index} is not a scoring detail (type ${parsed[index - 1].efficacy.Type})`);
  }
}

function passiveTriggerMatchesPhase(tr: PlainSkillDetailTrigger, index: number, phase: string): boolean {
  if (tr.Type === 43n) return phase === 'after_opp_active';
  if (phase === 'after_opp_active') return false;
  switch (tr.Type) {
    case 1n: case 2n: case 5n: case 6n: case 7n: case 8n: case 37n: return phase === 'pre_main';
    case 13n: if (tr.ID === 'tg-stamina_higher-100' && index > 0) return phase === 'pre_main'; break;
  }
  return phase === 'post_main';
}

function deferredTriggerless(ctx: SoloTriggerContext): boolean {
  return ctx.Phase === 'pre_main' && ctx.ChartIndex > 0 &&
    (ctx.ChartType === 2n || ctx.ChartType === 3n) && ctx.MainActorSlot < 0;
}

export class SoloLiveState extends SoloState {
  hasRuntimePassive(card: number, index: number): boolean {
    if (card === 999 || card === 1000) {
      return (card === 999 || this.isBattle) && this.liveBonus[card - 999].some(skill => skill.status.SkillIndex === index);
    }
    return this.skills[card - 1]?.some(skill => skill.status.SkillIndex === index && skill.skill.CategoryType === 3n) ?? false;
  }

  validateSoloDecisions(charts: TransitionMusicChart[], decisions: Map<bigint, SoloChartDecision>): void {
    this.validateDecisions(charts, decisions);
  }

  validateBattleDecisions(charts: TransitionMusicChart[], decisions: Map<bigint, BattleChartDecision>): void {
    this.validateDecisions(charts, decisions);
  }

  private validateDecisions(charts: TransitionMusicChart[], decisions: ReadonlyMap<bigint, SoloChartDecision | BattleChartDecision>): void {
    if (!decisions.size) return;
    const active = new Map(charts.filter(row => row.Type !== 0n).map(row => [row.Number, row]));
    for (const [number, choice] of decisions) {
      const battle = 'SoloChartDecision' in choice ? choice : undefined;
      const dec = 'SoloChartDecision' in choice ? choice.SoloChartDecision : choice;
      if (dec.ChartNumber !== 0n && dec.ChartNumber !== number) {
        throw invalid('Decision', `decision key ${number} disagrees with chart_number ${dec.ChartNumber}`);
      }
      const row = active.get(number);
      if (!row) throw invalid('Decision', 'decision for unknown or inactive chart ' + number);
      const winner = battle?.ClashWinnerCardIndex;
      const first = battle?.ClashFirstCardIndex;
      if (row.Type === 1n) {
        if (dec.Main) throw invalid('Decision', `chart ${number} is Beat chart, unexpected main decision`);
        if (winner !== undefined) throw invalid('Decision', `chart ${number} is Beat chart, unexpected clash_winner_card_index`);
        if (first !== undefined) throw invalid('Decision', `chart ${number} is Beat chart, unexpected clash_first_card_index`);
        const seen = new Set<number>();
        for (const beat of dec.Beats) {
          if (beat.CardIndex < 1 || beat.CardIndex > this.cards.length) throw invalid('Decision', `chart ${number} beat decision card_index ${beat.CardIndex} out of 1..${this.cards.length}`);
          if (seen.has(beat.CardIndex)) throw invalid('Decision', `chart ${number} duplicate beat decision card_index ${beat.CardIndex}`);
          seen.add(beat.CardIndex);
          validateDrawPermilValue(beat.DrawPermil, beat.hasDrawPermil);
        }
      } else {
        if (dec.Beats.length) throw invalid('Decision', `chart ${number} (type ${row.Type}) cannot contain beat decisions`);
        if (dec.Main) {
          validateDrawPermilValue(dec.Main.DrawPermil, dec.Main.hasDrawPermil);
          validateDetailDrawPermils(dec.Main.DetailDrawPermils);
        }
        const pos = Number(row.Position);
        if (winner !== undefined && winner !== 0 && winner !== pos && winner !== 5 + pos) {
          throw invalid('Decision', `chart ${number} clash_winner_card_index ${winner} invalid for lane position ${pos}`);
        }
        if (first !== undefined && first !== pos && first !== 5 + pos) {
          throw invalid('Decision', `chart ${number} clash_first_card_index ${first} invalid for lane position ${pos}`);
        }
      }
      const seen = new Set<string>();
      for (const passive of dec.Passives) {
        if (!(passive.Phase === 'pre_main' || passive.Phase === 'post_main' ||
              (this.isBattle && passive.Phase === 'after_opp_active'))) {
          const role = passive.Phase === 'after_opp_active' ? 'solo ' : '';
          throw invalid('Decision', `chart ${number} invalid ${role}passive phase ${JSON.stringify(passive.Phase)}`);
        }
        if (passive.SkillIndex <= 0 || !this.hasRuntimePassive(passive.CardIndex, passive.SkillIndex)) {
          throw invalid('Decision', `chart ${number} passive decision references unknown skill (${passive.CardIndex}, ${passive.SkillIndex})`);
        }
        const key = [passive.CardIndex, passive.SkillIndex, passive.Phase].join(':');
        if (seen.has(key)) throw invalid('Decision', `chart ${number} duplicate passive decision (${passive.CardIndex}, ${passive.SkillIndex}, ${passive.Phase})`);
        seen.add(key);
        validateDrawPermilValue(passive.DrawPermil, passive.hasDrawPermil);
        validateDrawPermilValue(passive.ImplicitDrawPermil, passive.hasImplicitDraw);
        validateDetailDrawPermils(passive.DetailDrawPermils);
      }
    }
  }

  runLiveBonusScan(ctx: SoloTriggerContext, dec: SoloChartDecision | undefined, totalAud: bigint,
                   teamRec: boolean[], onlyRecovered: boolean): SoloSkillResult[] {
    const results: SoloSkillResult[] = [];
    if (ctx.Phase !== 'pre_main' && ctx.Phase !== 'post_main') return results;
    for (const [team, skills] of this.liveBonus.entries()) {
      const card = 999 + team;
      for (const skill of skills) {
        const { level, status } = skill;
        if (status.CoolTime > 0n || (level.LimitCount > 0n && status.RemainCount <= 0n)) continue;
        const c = { ...ctx, ActorSlot: -1, ActorTeam: team, TriggeredSlots: [] as number[] };
        if (!level.TriggerID) {
          if (onlyRecovered || deferredTriggerless(ctx)) continue;
        } else {
          if (ctx.Phase === 'pre_main' && ctx.MainActorSlot >= 0) continue;
          const tr = this.master.Triggers.get(level.TriggerID)!;
          if (onlyRecovered !== (tr.Type === 26n) || !passiveTriggerMatchesPhase(tr, ctx.ChartIndex, ctx.Phase)) continue;
          const [matched, slots] = evaluateSoloTrigger(tr, c, this, this.master);
          if (!matched) continue;
          c.TriggeredSlots = slots;
        }
        const pd = dec?.Passives.find(d => d.CardIndex === card && d.SkillIndex === status.SkillIndex && d.Phase === ctx.Phase);
        const [details, , recovered] = applySkillDetailsFull(this, 3n, -1, status.SkillIndex, level, skill.parsed,
          c, 0n, false, pd?.DrawPermil ?? 0n, pd?.hasDrawPermil ?? false, pd?.DetailDrawPermils, totalAud);
        if (level.LimitCount > 0n && status.RemainCount > 0n) status.RemainCount--;
        status.CoolTime = level.LimitCount === 0n || status.RemainCount > 0n ? level.CoolTime : 0n;
        if (recovered) teamRec[team] = true;
        results.push(newSoloSkillResult({
          Phase: ctx.Phase, CardIndex: card, SkillIndex: status.SkillIndex, SkillID: skill.skill.ID, Activated: true,
          UserCombos: [...this.combos], UserScores: [...this.userScores], Cards: this.snapshotAllCards(), Details: details,
        }));
      }
    }
    return results;
  }

  scanCardPassives(ctx: SoloTriggerContext, order: number[], dec: SoloChartDecision | undefined,
                   totalAud: bigint, acted: boolean[][], trigFilter: number, onlyRecovered: boolean,
                   teamCrit: boolean[], teamRec: boolean[]): SoloSkillResult[] {
    const results: SoloSkillResult[] = [];
    for (const slot of order) {
      if (this.hasProjectedStatus(slot, 1009)) continue;
      const team = Math.trunc(slot / 5);
      for (const skill of this.skills[slot]) {
        const { level, status } = skill;
        if (skill.skill.CategoryType !== 3n || status.CoolTime > 0n) continue;
        const kind = status.SkillIndex >= 1000 ? 1 : 0;
        if (acted[slot][kind] || (level.LimitCount > 0n && status.RemainCount <= 0n)) continue;
        const c = { ...ctx, ActorSlot: slot, ActorTeam: team, TriggeredSlots: [] as number[] };
        if (!level.TriggerID) {
          if (onlyRecovered || deferredTriggerless(ctx) || ctx.Phase === 'after_opp_active') continue;
        } else {
          const tr = this.master.Triggers.get(level.TriggerID)!;
          if (onlyRecovered ? tr.Type !== 26n : ctx.Phase === 'post_main' && tr.Type === 26n) continue;
          const beforeCrit = tr.Type === 7n || tr.Type === 8n;
          if (trigFilter === soloTrigFilterExcludeBeforeCrit && beforeCrit) continue;
          if (trigFilter === soloTrigFilterOnlyBeforeCrit && !beforeCrit) continue;
          if (!passiveTriggerMatchesPhase(tr, ctx.ChartIndex, ctx.Phase)) continue;
          const [matched, slots] = evaluateSoloTrigger(tr, c, this, this.master);
          if (!matched) continue;
          c.TriggeredSlots = slots;
        }
        const fee = this.staminaFee(slot, level);
        if (this.cards[slot].Stamina < fee) continue;
        const pd = dec?.Passives.find(d => d.CardIndex === slot + 1 && d.SkillIndex === status.SkillIndex && d.Phase === ctx.Phase);
        const draw = pd?.DrawPermil ?? 0n;
        const hasDraw = pd?.hasDrawPermil ?? false;
        const separateDraw = pd !== undefined && (pd.hasImplicitDraw || pd.ImplicitDrawPermil !== 0n);
        const implicitDraw = separateDraw ? pd.ImplicitDrawPermil : draw;
        const hasImplicitDraw = separateDraw || hasDraw;
        if (!this.checkProbability(level.ProbabilityPermille, slot, pd?.Activated)) continue;
        validateDrawPermilValue(draw, hasDraw);
        validateDrawPermilValue(implicitDraw, hasImplicitDraw);
        this.actCounts[slot]++;
        acted[slot][kind] = true;
        this.cards[slot].Stamina -= fee;
        this.cumStaminaPaid[slot] += fee;
        const critical = pd?.Critical ?? false;
        if (critical) teamCrit[team] = true;
        if (level.LimitCount > 0n && status.RemainCount > 0n) status.RemainCount--;
        c.MainCritical = critical;

        const implicitRate = this.projectedStatusValue(slot, 23);
        let implicitScore = 0n;
        let implicitPermil = 0n;
        let implicitDrawScores: bigint[] = [];
        if (implicitRate > 0n) {
          implicitPermil = this.drawPermilChecked(implicitDraw, hasImplicitDraw);
          const efficacy = newSoloParsedEfficacy({
            category: soloCatScore, efficacy: newOpeningEfficacy({ Type: 1n }), ratePermille: implicitRate,
          });
          const scoreAt = (d: bigint) => computeSkillDetailScore(this, 3n, slot, level, efficacy, c, fee, critical, d, totalAud);
          implicitScore = scoreAt(implicitPermil);
          if (this.includeDrawSpectrum) implicitDrawScores = Array.from({ length: 101 }, (_, i) => scoreAt(BigInt(950 + i)));
        } else if (pd?.hasImplicitDraw) {
          throw invalid('Decision', `passive (${slot + 1},${status.SkillIndex}) specifies implicit_draw_permille without active Status 23`);
        }
        const [details, score, recovered] = applySkillDetailsFull(this, 3n, slot, status.SkillIndex, level, skill.parsed,
          c, fee, critical, draw, hasDraw, pd?.DetailDrawPermils, totalAud);
        if (implicitScore > 0n) {
          this.cardScores[slot] = BigInt.asIntN(64, this.cardScores[slot] + implicitScore);
          this.userScores[team] = BigInt.asIntN(64, this.userScores[team] + implicitScore);
        }
        status.CoolTime = level.LimitCount === 0n || status.RemainCount > 0n ? this.skillCooldownDuration(slot, skill) : 0n;
        if (recovered) teamRec[team] = true;
        results.push(newSoloSkillResult({
          Phase: ctx.Phase, CardIndex: slot + 1, SkillIndex: status.SkillIndex, SkillID: skill.skill.ID, Activated: true,
          Critical: critical, StaminaFee: fee, Score: BigInt.asIntN(64, score + (implicitScore > 0n ? implicitScore : 0n)),
          ImplicitScore: implicitScore, ImplicitDrawPermil: implicitPermil, ImplicitDrawGroup: implicitRate > 0n ? 'implicit' : '',
          ImplicitDrawScores: implicitDrawScores, UserCombos: [...this.combos], UserScores: [...this.userScores],
          Cards: this.snapshotAllCards(), Details: details,
        }));
      }
    }
    return results;
  }

  runPassiveScan(ctx: SoloTriggerContext, dec: SoloChartDecision | undefined, totalAud: bigint, acted: boolean[][],
                 filter: number, teamCrit: boolean[], teamRec: boolean[]): SoloSkillResult[] {
    const order = this.cards.map((_, i) => i).sort((a, b) =>
      this.cards[a].Mental === this.cards[b].Mental ? a - b : this.cards[a].Mental > this.cards[b].Mental ? -1 : 1);
    const results: SoloSkillResult[] = [];
    if (filter !== soloTrigFilterOnlyBeforeCrit && (ctx.Phase === 'pre_main' || ctx.Phase === 'post_main')) {
      results.push(...this.runLiveBonusScan(ctx, dec, totalAud, teamRec, false));
    }
    results.push(...this.scanCardPassives(ctx, order, dec, totalAud, acted, filter, false, teamCrit, teamRec));
    if (filter !== soloTrigFilterOnlyBeforeCrit && ctx.Phase === 'post_main') {
      const recoveryContext = () => ({
        ...ctx, TeamRecovered: [...teamRec], RecoveredSlots: this.chartRecoveredSlots.map(s => [...s]), AnyRecoveredOnChart: teamRec[0],
      });
      results.push(...this.runLiveBonusScan(recoveryContext(), dec, totalAud, teamRec, true));
      results.push(...this.scanCardPassives(recoveryContext(), order, dec, totalAud, acted, filter, true, teamCrit, teamRec));
    }
    return results;
  }

  executeBeats(effIdx: number, beatRate: bigint, totalAud: bigint, dec: SoloChartDecision | undefined,
               acted: boolean[][], passives: SoloSkillResult[] | undefined, teamCrit: boolean[], teamRec: boolean[]): SoloBeatResult[] {
    const results: SoloBeatResult[] = [];
    if (beatRate <= 0n) return results;
    for (const [slot, card] of this.cards.entries()) {
      const bd = dec?.Beats.find(b => b.CardIndex === slot + 1);
      const critical = bd?.Critical ?? this.checkCritical(slot);
      if (critical && passives) {
        const ctx = this.triggerContext('pre_main', effIdx, 1n, slot, true, teamCrit, teamRec);
        const events = this.runPassiveScan(ctx, dec, totalAud, acted, soloTrigFilterOnlyBeforeCrit, teamCrit, teamRec);
        for (const event of events) event.BeforeBeatCardIndex = slot + 1;
        passives.push(...events);
      }
      const draw = this.drawPermilChecked(bd?.DrawPermil ?? 0n, bd?.hasDrawPermil ?? false);
      const effects = new Map(this.projectEffects(slot).map(e => [e.StatusType, e]));
      let bonus = 1000n + card.StaticBeatBonus + (effects.get(4)?.Value ?? 0n) + (effects.get(5)?.Value ?? 0n);
      const boost = effects.get(57);
      if (boost && boost.Value2 > 0n && card.Stamina >= boost.Value2) {
        card.Stamina -= boost.Value2;
        this.cumStaminaPaid[slot] += boost.Value2;
        bonus += boost.Value;
      }
      const crit = critical ? 1500n + card.StaticCritBonus + (effects.get(8)?.Value ?? 0n) : 1000n;
      const base = (card.Dance * this.quest.BeatDanceWeightPermil / 1000n) +
        (card.Vocal * this.quest.BeatVocalWeightPermil / 1000n) +
        (card.Visual * this.quest.BeatVisualWeightPermil / 1000n);
      const [audience, direct] = this.audienceFactor(slot, totalAud);
      const combo = this.comboFactor(slot);
      const character = this.characterAdvantageFactor(slot);
      const factors = [beatRate, audience + direct, combo, bonus, crit];
      if (character !== 1000n) factors.push(character);
      const scoreAt = (d: bigint) =>
        floorPermilleProductWithFlat('solis-beat-score-v1', base, card.StaticFlatBeatAdd, ...factors, d);
      results.push(newSoloBeatResult({
        CardIndex: slot + 1, Critical: critical, Score: scoreAt(draw), DrawPermil: draw,
        DrawScores: this.includeDrawSpectrum ? Array.from({ length: 101 }, (_, i) => scoreAt(BigInt(950 + i))) : [],
      }));
    }
    // Interleaved before-critical passives see the scores from the preceding chart.
    for (const result of results) {
      const slot = result.CardIndex - 1;
      const team = Math.trunc(slot / 5);
      this.userScores[team] = BigInt.asIntN(64, this.userScores[team] + result.Score);
      this.cardScores[slot] = BigInt.asIntN(64, this.cardScores[slot] + result.Score);
    }
    this.combos[0]++;
    if (this.isBattle) this.combos[1]++;
    return results;
  }

  prepareMainCandidate(slot: number, category: bigint): [SoloSkillRuntime | undefined, bigint, boolean, number] {
    if (this.hasProjectedStatus(slot, 1004)) return [undefined, 0n, false, 0];
    let first: SoloSkillRuntime | undefined;
    let firstFee = 0n;
    let hasCategory = false;
    for (const skill of this.skills[slot]) {
      if (skill.skill.CategoryType !== category) continue;
      hasCategory = true;
      if (skill.status.CoolTime > 0n || (skill.level.LimitCount > 0n && skill.status.RemainCount <= 0n)) continue;
      const fee = this.staminaFee(slot, skill.level);
      if (!first) {
        first = skill;
        firstFee = fee;
      }
      if (this.cards[slot].Stamina >= fee) return [skill, fee, true, 0];
    }
    return [first, firstFee, false, hasCategory ? SkillFailureType.Unknown : SkillFailureType.CategoryMismatch];
  }

  buildMainFailure(slot: number, category: bigint): BattleSkillFailure {
    const result = newBattleSkillFailure({ CardIndex: slot + 1 });
    if (this.hasProjectedStatus(slot, 1004)) {
      result.Type = SkillFailureType.InSkillImpossibleEffect;
    } else if (!this.skills[slot].some(skill => skill.skill.CategoryType === category)) {
      result.Type = SkillFailureType.CategoryMismatch;
    } else {
      result.EachFailureTypes = this.skills[slot].map(({ skill, status, level }) => {
        if (skill.CategoryType !== category) return SkillFailureType.CategoryMismatch;
        if (status.CoolTime > 0n) return SkillFailureType.InCoolTime;
        if (level.LimitCount > 0n && status.RemainCount <= 0n) return SkillFailureType.NoRemainingCount;
        if (this.cards[slot].Stamina < this.staminaFee(slot, level)) return SkillFailureType.StaminaShortage;
        return SkillFailureType.Unknown;
      });
    }
    return result;
  }

  executeMainWithBeforePassives(effIdx: number, type: bigint, slot: number, chosen: SoloSkillRuntime,
                                dec: SoloChartDecision | undefined, totalAud: bigint, acted: boolean[][],
                                passives: SoloSkillResult[], teamCrit: boolean[], teamRec: boolean[],
                                skipPass1: boolean): [SoloSkillResult | undefined, boolean, bigint] {
    if (!skipPass1) {
      const before = this.triggerContext('pre_main', effIdx, type, slot, false, teamCrit, teamRec);
      passives.push(...this.runPassiveScan(before, dec, totalAud, acted, soloTrigFilterExcludeBeforeCrit, teamCrit, teamRec));
    }
    // Charge attempts before resolving misses and before taking critical-passive snapshots.
    const fee = this.staminaFee(slot, chosen.level);
    this.cards[slot].Stamina -= fee;
    if (this.cards[slot].Stamina < 0n) this.cards[slot].Stamina = 0n;
    this.cumStaminaPaid[slot] += fee;
    const fired = this.checkMainSkillProbability(slot, chosen.level.ProbabilityPermille, totalAud, dec?.Main?.Fired);
    const critical = fired && this.checkCritical(slot, dec?.Main?.Critical);
    const team = Math.trunc(slot / 5);
    if (!fired) {
      if (!this.hasProjectedStatus(slot, 10)) this.combos[team] = 0n;
      return [undefined, true, fee];
    }
    if (critical) {
      const before = this.triggerContext('pre_main', effIdx, type, slot, true, teamCrit, teamRec);
      passives.push(...this.runPassiveScan(before, dec, totalAud, acted, soloTrigFilterOnlyBeforeCrit, teamCrit, teamRec));
    }
    this.actCounts[slot]++;
    if (chosen.level.LimitCount > 0n && chosen.status.RemainCount > 0n) chosen.status.RemainCount--;
    const detail = this.triggerContext('detail', effIdx, type, slot, critical, [false, false], [false, false]);
    detail.ActorSlot = slot;
    detail.ActorTeam = team;
    detail.MainCategory = type === 3n ? 1n : 2n;
    const [details, score, recovered] = applySkillDetailsFull(this, detail.MainCategory, slot, chosen.status.SkillIndex,
      chosen.level, chosen.parsed, detail, fee, critical, dec?.Main?.DrawPermil ?? 0n, dec?.Main?.hasDrawPermil ?? false,
      dec?.Main?.DetailDrawPermils, totalAud);
    chosen.status.CoolTime = chosen.level.LimitCount === 0n || chosen.status.RemainCount > 0n ?
      this.skillCooldownDuration(slot, chosen) : 0n;
    this.combos[team]++;
    if (critical) teamCrit[team] = true;
    if (recovered) teamRec[team] = true;
    return [newSoloSkillResult({
      Phase: 'main', CardIndex: slot + 1, SkillIndex: chosen.status.SkillIndex, SkillID: chosen.skill.ID,
      Activated: true, Critical: critical, StaminaFee: fee, Score: score, UserCombos: [...this.combos],
      UserScores: [...this.userScores], Cards: this.snapshotAllCards(), Details: details,
    }), false, fee];
  }
}

export function newSoloLiveState(master: SoloMasterTables, quest: SoloQuest, mood: bigint, cards: SoloCardInput[],
                                 battle: boolean, seed: bigint): SoloLiveState {
  return new SoloLiveState(master, quest, mood, cards, battle, seed);
}

export function evaluateSoloLive(input: SoloLiveInput, master: SoloMasterTables): SoloLiveResult {
  if (input.TotalAudience < 0n || input.BeatRatePermille < 0n || input.CriticalThreshold < 0n) {
    throw invalid('SoloLiveInput', 'negative total_audience_amount, beat_rate_permille, or critical_threshold');
  }
  const quest = master.Quests.get(input.QuestID);
  if (!quest) throw invalid('Quest', 'missing quest ' + input.QuestID);
  validateQuestRules(quest, master);
  const rows = master.MusicCharts.get(quest.MusicChartPatternID);
  if (!rows?.length) throw invalid('MusicChartPattern', 'missing chart ' + quest.MusicChartPatternID);
  const charts = [...rows].sort((a, b) => a.Number < b.Number ? -1 : a.Number > b.Number ? 1 : 0);
  validateOrderedCharts(charts);
  let beatRate = input.BeatRatePermille;
  if (beatRate === 0n && charts.some(row => row.Type === 1n)) [beatRate] = derivePrestartBeatRatePermille(quest, master);
  const state = newSoloLiveState(master, quest, input.MoodType, input.Cards, false, input.RNGSeed);
  const supplement = master.QuestCriticalThresholds.get(quest.ID) ?? 0n;
  if (input.CriticalThreshold > 0n) state.criticalThreshold = input.CriticalThreshold;
  else if (supplement > 0n) state.criticalThreshold = supplement;
  else if (quest.MentalThreshold > 0n) state.criticalThreshold = quest.MentalThreshold > 3150n ? 3150n : quest.MentalThreshold;
  state.fanEngagePermil[0] = input.FanEngagePermil;
  state.includeDrawSpectrum = input.IncludeDrawSpectrum;
  state.cardAudiences = resolveCardAudiences('SoloLiveInput', input.CardAudiences, input.HasCardAudiences);
  if (input.CardCandidates.some(v => v > 0n)) state.cardCandidates = [...input.CardCandidates];
  state.initLiveBonusTeam(0, input.LiveBonusSkills, quest.LiveBonusGroupID);
  state.validateSoloDecisions(charts, input.Decisions);

  const result = newSoloLiveResult({
    QuestID: input.QuestID, TotalAudience: input.TotalAudience, ClearScore: quest.ClearScore,
    BeatRatePermille: beatRate, OpeningCards: state.snapshotAllCards(),
  });
  for (const row of charts) {
    if (row.Type === 0n) continue;
    const index = result.Charts.length;
    const decision = input.Decisions.get(row.Number);
    const chart = newSoloChartResult({
      ChartNumber: row.Number, ChartType: row.Type, Position: row.Position, AttributeType: state.chartAttributeType(row),
    });
    const slot = Number(row.Position) - 1;
    const category = row.Type === 3n ? 1n : 2n;
    state.wakeHeldForChart(row.Type, slot);
    let locked: SoloSkillRuntime | undefined;
    if (row.Type !== 1n) {
      const [candidate, , eligible] = state.prepareMainCandidate(slot, category);
      if (eligible) locked = candidate;
    }
    const teamCrit = [false, false], teamRec = [false, false];
    state.chartRecoveredSlots = [[], []];
    const acted = state.cards.map(() => [false, false]);
    const pre = state.triggerContext('pre_main', index, row.Type, locked ? slot : -1, false, teamCrit, teamRec);
    chart.Passives.push(...state.runPassiveScan(pre, decision, input.TotalAudience, acted, soloTrigFilterExcludeBeforeCrit, teamCrit, teamRec));
    if (row.Type === 1n) {
      chart.Beats = state.executeBeats(index, beatRate, input.TotalAudience, decision, acted, chart.Passives, teamCrit, teamRec);
      if (chart.Beats.some(b => b.Critical)) teamCrit[0] = true;
    } else {
      let chosen = locked;
      if (!chosen || state.hasProjectedStatus(slot, 1004) || chosen.status.CoolTime !== 0n ||
          (chosen.level.LimitCount !== 0n && chosen.status.RemainCount <= 0n)) {
        const [candidate, , eligible] = state.prepareMainCandidate(slot, category);
        chosen = eligible ? candidate : undefined;
      }
      if (!chosen) {
        if (decision?.Main?.Fired === true) throw invalid('Decision', `chart ${row.Number} main decision forced fired=true when slot ${slot + 1} cannot activate`);
        chart.Failures = [state.buildMainFailure(slot, category)];
        chart.MainComboBreak = !state.hasProjectedStatus(slot, 10);
        if (chart.MainComboBreak) state.combos[0] = 0n;
      } else {
        const [main, missed, fee] = state.executeMainWithBeforePassives(index, row.Type, slot, chosen, decision,
          input.TotalAudience, acted, chart.Passives, teamCrit, teamRec, locked !== undefined);
        chart.MainSkill = main;
        if (missed) {
          chart.Failures = [newBattleSkillFailure({ CardIndex: slot + 1, Type: SkillFailureType.Miss })];
          chart.MainStaminaFee = fee;
          chart.MainComboBreak = !state.hasProjectedStatus(slot, 10);
        }
      }
      if (chart.Failures.length) {
        chart.MainCards = state.snapshotAllCards();
        chart.MainUserCombos = [...state.combos];
        chart.MainUserScores = [...state.userScores];
      }
    }
    const tickRec = state.tickEndOfChart();
    for (let team = 0; team < 2; team++) if (tickRec[team]) teamRec[team] = true;
    const post = state.triggerContext('post_main', index, row.Type, slot, teamCrit[0], teamCrit, teamRec);
    chart.Passives.push(...state.runPassiveScan(post, decision, input.TotalAudience, acted, soloTrigFilterAll, teamCrit, teamRec));
    chart.Combo = state.combos[0];
    chart.TotalScore = state.userScores[0];
    chart.Cards = state.snapshotAllCards();
    result.Charts.push(chart);
  }
  result.TotalScore = state.userScores[0];
  result.Cleared = result.TotalScore >= result.ClearScore;
  result.CardScores = [...state.cardScores];
  return result;
}
