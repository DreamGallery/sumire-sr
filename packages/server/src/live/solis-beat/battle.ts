import { SkillFailureType } from '../enums.ts';
import { derivePrestartBeatRatePermille } from './master.ts';
import { invalid } from './masterErrors.ts';
import {
  buildSoloCardInputs, newSoloLiveState, resolveCardAudiences, soloTrigFilterAll, soloTrigFilterExcludeBeforeCrit,
  validateOrderedCharts, validateQuestRules, type SoloLiveState,
} from './solo.ts';
import {
  newBattleChartResult, newBattleLiveResult, newBattleSkillFailure, newSoloMasterTables,
  type BattleChartDecision, type BattleLiveInput, type BattleLiveResult, type BattleSkillFailure, type CardDefinition,
  type DeckAttributes, type ProvidedInitialLiveSkill, type SoloMasterTables, type SoloSkillRuntime,
} from './records.ts';

export function buildBattleTeamInputs(
  attrs: DeckAttributes, skills: ProvidedInitialLiveSkill[][], cards: Map<string, CardDefinition>,
  roles: bigint[], indexBase: number,
) {
  const team = buildSoloCardInputs(attrs, skills, newSoloMasterTables(), cards, roles);
  for (const card of team) card.CardIndex += indexBase;
  return team;
}

export function innateAttributeFromRatios(dance: bigint, vocal: bigint, visual: bigint): number {
  const values = [dance, vocal, visual];
  return values.findIndex((v, i) => v > values[(i + 1) % 3] && v > values[(i + 2) % 3]);
}

export function allocateBattleAudience(candidates: bigint[], capacity: bigint): bigint[] {
  if (candidates.length !== 10) throw invalid('BattleLiveInput', 'expected ten candidate weights');
  const weights = candidates.map(v => v > 0n ? v : 0n);
  if (capacity <= 0n) return weights.fill(0n);
  const total = weights.reduce((a, b) => a + b, 0n);
  if (!total) return weights.fill(capacity / 10n);
  const audience = weights.map(v => capacity * v / total);
  let remaining = capacity - audience.reduce((a, b) => a + b, 0n);
  for (let i = 0; i < 10 && remaining > 0n; i++) {
    if (weights[i] > 0n) {
      audience[i]++;
      remaining--;
    }
  }
  return audience;
}

export function battleClashStaminaPermil(stamina: bigint, maximum: bigint): bigint {
  if (maximum <= 0n) return 1000n;
  if (stamina <= 0n) return 300n;
  const bucket = (stamina * 20n + maximum - 1n) / maximum;
  if (bucket >= 20n) return 1000n;
  return bucket >= 10n ? 1000n - 25n * (20n - bucket) : 750n - 50n * (10n - bucket);
}

function clashPower(state: SoloLiveState, slot: number, lane: bigint): bigint {
  const card = state.cards[slot];
  const attribute = lane === 1n ? card.Dance : lane === 3n ? card.Visual : card.Vocal;
  const successBonus = state.projectEffects(slot).find(e => e.StatusType === 13)?.Value2 ?? 0n;
  return BigInt.asIntN(64, attribute * (battleClashStaminaPermil(card.Stamina, state.maxStamina[slot]) + successBonus));
}

interface Clash {
  slot: number;
  skill?: SoloSkillRuntime;
  failures: BattleSkillFailure[];
}

function resolveClash(
  state: SoloLiveState, chart: bigint, type: bigint, lane: number, powers: bigint[], decision?: BattleChartDecision,
): Clash {
  const category = type === 3n ? 1n : 2n;
  const slots = [lane, lane + 5];
  const candidates = slots.map(slot => state.prepareMainCandidate(slot, category));
  const hardFailure = slots.map(slot => {
    const Type = state.hasProjectedStatus(slot, 1004) ? SkillFailureType.InSkillImpossibleEffect
      : state.skills[slot].some(sk => sk.skill.CategoryType === category) ? undefined : SkillFailureType.CategoryMismatch;
    return Type === undefined ? undefined : newBattleSkillFailure({ CardIndex: slot + 1, Type });
  });

  // Mandatory failures preserve lane order. Among two eligible lanes a tie
  // belongs to the player. Recorded decisions can supply the original priority.
  const preferred = decision?.ClashFirstCardIndex ?? (decision?.ClashWinnerCardIndex || undefined);
  const rivalFirst = preferred !== undefined ? preferred === slots[1] + 1 : powers[1] > powers[0];
  const order = hardFailure.some(Boolean) ? [0, 1] : rivalFirst ? [1, 0] : [0, 1];
  const failures = order.flatMap(i => hardFailure[i] ? [hardFailure[i]!] : []);
  const available = order.filter(i => !hardFailure[i]);
  const winner = available.find(i => candidates[i][2]);
  for (const i of available) {
    if (i === winner) continue;
    failures.push(winner !== undefined && i !== available[0]
      ? newBattleSkillFailure({ CardIndex: slots[i] + 1, Type: SkillFailureType.OpponentActivation })
      : state.buildMainFailure(slots[i], category));
  }
  const slot = winner === undefined ? -1 : slots[winner];
  const required = decision?.ClashWinnerCardIndex;
  if (required === 0 && slot >= 0) throw invalid('Decision', `chart ${chart} clash_winner_card_index=0 conflicts with eligible card ${slot + 1}`);
  if (required !== undefined && required !== slot + 1) throw invalid('Decision', `chart ${chart} clash winner card ${required} cannot activate main skill`);
  return { slot, skill: winner === undefined ? undefined : candidates[winner][0], failures };
}

export function simulateBattleLive(input: BattleLiveInput, master: SoloMasterTables): BattleLiveResult {
  if (input.TotalAudience < 0n || input.BeatRatePermille < 0n || input.CriticalThreshold < 0n) {
    throw invalid('BattleLiveInput', 'negative total_audience_amount, beat_rate_permille, or critical_threshold');
  }
  const quest = input.Quest ?? master.Quests.get(input.QuestID);
  if (!quest) throw invalid('Quest', 'missing quest ' + input.QuestID);
  validateQuestRules(quest, master);
  const chart = master.MusicCharts.get(quest.MusicChartPatternID);
  if (!chart?.length) throw invalid('MusicChartPattern', 'missing chart ' + quest.MusicChartPatternID);
  const rows = [...chart].sort((a, b) => a.Number < b.Number ? -1 : a.Number > b.Number ? 1 : 0);
  validateOrderedCharts(rows);
  const beats = rows.filter(r => r.Type === 1n).length;
  let rate = input.BeatRatePermille;
  if (!rate && beats) rate = quest.MusicID ? derivePrestartBeatRatePermille(quest, master)[0] : 8000n / BigInt(beats);
  const audience = input.TotalAudience > 0n ? input.TotalAudience : quest.MaxCapacity;
  if (input.CardCandidates.length !== 10) throw invalid('BattleLiveInput', 'card_candidates must contain ten entries');
  // Older inputs encode an omitted candidate vector as ten zeros.
  const cards = input.CardCandidates.some(value => value !== 0n)
    ? input.Cards.map((card, i) => ({ ...card, ScoreAudienceCandidate: input.CardCandidates[i] }))
    : input.Cards;
  const state = newSoloLiveState(master, quest, input.MoodType, cards, true, input.RNGSeed);
  const critical = input.CriticalThreshold || master.QuestCriticalThresholds.get(quest.ID) || 0n;
  if (critical > 0n) state.criticalThreshold = critical;
  else if (quest.MentalThreshold > 0n) state.criticalThreshold = quest.MentalThreshold > 3150n ? 3150n : quest.MentalThreshold;
  state.fanEngagePermil = [...input.FanEngagePermil];
  state.includeDrawSpectrum = input.IncludeDrawSpectrum;
  state.cardAudiences = resolveCardAudiences('BattleLiveInput', input.CardAudiences, input.HasCardAudiences);
  state.initBattleScoreSeats(audience);
  for (let team = 0; team < 2; team++) state.initLiveBonusTeam(team, input.LiveBonusSkills[team], quest.LiveBonusGroupID);
  state.validateBattleDecisions(rows, input.Decisions);
  const result = newBattleLiveResult({
    QuestID: input.QuestID || quest.ID, BeatRatePermille: rate, TotalAudience: audience, OpeningCards: state.snapshotAllCards(),
  });
  for (const row of rows) {
    if (!row.Type) continue;
    const idx = result.Charts.length;
    const override = input.Decisions.get(row.Number);
    const decision = override?.SoloChartDecision;
    const step = newBattleChartResult({
      ChartNumber: row.Number, ChartType: row.Type, AttributeType: state.chartAttributeType(row), Position: row.Position,
    });
    const lane = Number(row.Position) - 1;
    const main = (row.Type === 2n || row.Type === 3n) && lane >= 0 && lane < 5;
    const powers: bigint[] = [];
    if (main) {
      state.wakeHeldForChart(row.Type, lane);
      state.wakeHeldForChart(row.Type, lane + 5);
      powers.push(clashPower(state, lane, state.lanes[lane]), clashPower(state, lane + 5, state.lanes[lane]));
    }
    const crit = [false, false], recovered = [false, false];
    state.chartRecoveredSlots = [[], []];
    const acted = state.cards.map(() => [false, false]);
    const pre = state.triggerContext('pre_main', idx, row.Type, -1, false, crit, recovered);
    step.Passives.push(...state.runPassiveScan(pre, decision, audience, acted, soloTrigFilterExcludeBeforeCrit, crit, recovered));
    let winner = -1;
    if (row.Type === 1n) {
      step.Beats = state.executeBeats(idx, rate, audience, decision, acted, step.Passives, crit, recovered);
      for (const beat of step.Beats) if (beat.Critical) crit[Math.floor((beat.CardIndex - 1) / 5)] = true;
    } else if (main) {
      const clash = resolveClash(state, row.Number, row.Type, lane, powers, override);
      winner = clash.slot;
      step.Failures = clash.failures;
      if (winner < 0 && decision?.Main?.Fired) {
        throw invalid('Decision', `chart ${row.Number} main decision forced fired=true when neither slot can activate`);
      }
      if (winner >= 0 && clash.skill) {
        const [activation, missed, fee] = state.executeMainWithBeforePassives(idx, row.Type, winner, clash.skill,
          decision, audience, acted, step.Passives, crit, recovered, false);
        if (activation) {
          step.MainSkill = activation;
          if (row.Type === 2n) {
            const ctx = state.triggerContext('after_opp_active', idx, row.Type, winner, activation.Critical, crit, recovered);
            step.Passives.push(...state.runPassiveScan(ctx, decision, audience, acted, soloTrigFilterAll, crit, recovered));
          }
        } else if (missed) {
          step.Failures.push(newBattleSkillFailure({ CardIndex: winner + 1, Type: SkillFailureType.Miss }));
          const opponent = 1 - Math.floor(winner / 5);
          if (!state.hasProjectedStatus(opponent * 5 + lane, 10)) state.combos[opponent] = 0n;
          step.MainStaminaFee = fee;
        }
      } else {
        for (let team = 0; team < 2; team++) if (!state.hasProjectedStatus(team * 5 + lane, 10)) state.combos[team] = 0n;
      }
      if (!step.MainSkill) {
        step.MainComboBreak = !state.hasProjectedStatus(lane, 10);
        step.MainCards = state.snapshotAllCards();
        step.MainUserCombos = [...state.combos];
        step.MainUserScores = [...state.userScores];
      }
    }
    const tick = state.tickEndOfChart();
    recovered[0] ||= tick[0];
    recovered[1] ||= tick[1];
    const post = state.triggerContext('post_main', idx, row.Type, winner, crit.some(Boolean), crit, recovered);
    step.Passives.push(...state.runPassiveScan(post, decision, audience, acted, soloTrigFilterAll, crit, recovered));
    step.Combos = [...state.combos];
    step.UserScores = [...state.userScores];
    step.Cards = state.snapshotAllCards();
    result.Charts.push(step);
  }
  result.UserScores = [...state.userScores];
  result.Cleared = state.userScores[0] > state.userScores[1];
  result.CardScores = [...state.cardScores];
  return result;
}
