import {
  newSoloParsedEfficacy, type OpeningEfficacy, type OpeningStatusEffect,
  type SoloMasterTables, type SoloParsedEfficacy,
} from './records.ts';
import { decimalInt64, invalid, unsupported } from './masterErrors.ts';
import * as rules from './statusRules.ts';
import { validateSoloTarget, validateSoloTrigger } from './targets.ts';

const scoreTypes = new Set([1n, 4n, 5n, 6n, 7n, 8n, 9n, 39n, 43n, 54n, 55n, 67n]);

// Category, diagnostics, and the ID prefix of effects carrying a count.
const interactions = new Map<bigint, [number, string, string?]>([
  [24n, [rules.soloCatWeaknessRecovery, 'weakness recovery']],
  [44n, [rules.soloCatWeaknessInversion, 'weakness inversion']],
  [25n, [rules.soloCatExtendDuration, 'extend duration', 'ef-strength_effect_count_increase-']],
  [26n, [rules.soloCatIncreaseGrade, 'increase grade', 'ef-strength_effect_value_increase-']],
  [27n, [rules.soloCatCooldownReduce, 'cooldown reduction', 'ef-cool_time_reduction-']],
  [50n, [rules.soloCatCooldownIncrease, 'cooldown increase', 'ef-cool_time_increase-']],
  [73n, [rules.soloCatPassiveCooldownReset, 'passive cooldown reset']],
  [53n, [rules.soloCatLiveBonusCooldownReduce, 'live bonus cooldown reduction', 'ef-live_ability_cool_time_reduction-']],
  [45n, [rules.soloCatMigrateBeforeActive, 'migrate_before_active']],
  [46n, [rules.soloCatMigrateBeforeSpecial, 'migrate_before_special']],
  [66n, [rules.soloCatTransferAllStrength, 'transfer_all_strength']],
  [49n, [rules.soloCatStaminaConsume, 'stamina_consumption', 'ef-stamina_consumption-']],
  [65n, [rules.soloCatEraseAllStrength, 'erasing_all']],
  [111n, [rules.soloCatDecreaseGrade, 'strength_effect_value_decrease', 'ef-strength_effect_value_decrease-']],
]);

function trimPrefix(text: string, prefix: string): string {
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function trimChartSuffix(text: string): string {
  const suffix = '-chart_dependence';
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

/** Match ParseInt's return value when the reference ignores its range error. */
function parsedValue(token: string): bigint {
  const n = decimalInt64(token);
  if (n !== undefined) return n;
  if (!/^[+-]?\d+$/.test(token)) return 0n;
  return token.startsWith('-') ? -(1n << 63n) : (1n << 63n) - 1n;
}

function interactionAmount(id: string, prefix: string): bigint {
  return id.startsWith(prefix) ? decimalInt64(id.slice(prefix.length).split('-', 1)[0]) ?? 0n : 0n;
}

function amountBeforeTarget(id: string, prefix: string): bigint {
  const rest = trimPrefix(id, prefix);
  const end = rest.indexOf('-');
  return end > 0 ? parsedValue(rest.slice(0, end)) : 0n;
}

function soloDuration(e: OpeningEfficacy): number {
  const start = e.Description.lastIndexOf('[');
  if (start >= 0) {
    const rest = e.Description.slice(start + 1);
    const end = rest.indexOf('ビート]');
    const beats = end > 0 ? decimalInt64(rest.slice(0, end)) : undefined;
    if (beats !== undefined && beats > 0n && beats <= 2147483647n) return Number(beats);
  }
  return 999;
}

function parseEfficacy(e: OpeningEfficacy, master: SoloMasterTables): SoloParsedEfficacy {
  const p = newSoloParsedEfficacy({ efficacy: e });
  if (e.SkillTargetID) {
    const target = master.Targets.get(e.SkillTargetID);
    if (!target) throw invalid('SkillTarget', 'missing SkillTarget ' + e.SkillTargetID);
    validateSoloTarget(target);
    p.target = target;
    p.hasTarget = true;
  }
  const requireTarget = (kind: string) => {
    if (!p.hasTarget) throw invalid('SkillTarget', kind + ' requires SkillTargetID ' + e.ID);
  };
  if (scoreTypes.has(e.Type)) {
    const parts = e.ID.split('-');
    p.category = rules.soloCatScore;
    for (let i = parts.length - 1; i > 0; i--) {
      if (parts[i] !== 'chart_dependence') continue;
      const value = decimalInt64(parts[i - 1]);
      if (value !== undefined) {
        p.ratePermille = value;
        break;
      }
    }
    if (p.ratePermille <= 0n) {
      for (const part of parts.reverse()) {
        const rate = decimalInt64(part.replace(/\.+$/, ''));
        if (rate !== undefined && rate > 0n) {
          p.ratePermille = rate;
          break;
        }
      }
    }
    if (p.ratePermille <= 0n) throw invalid('SkillEfficacy', 'missing positive score rate in ' + e.ID);
    return p;
  }
  const interaction = interactions.get(e.Type);
  if (interaction) {
    const [category, name, prefix] = interaction;
    if (e.Type !== 53n) requireTarget(name);
    p.category = category;
    if (prefix) {
      p.amount = interactionAmount(e.ID, prefix);
      if (p.amount <= 0n) throw invalid('SkillEfficacy', 'missing positive amount in ' + e.ID);
    }
    return p;
  }
  switch (e.Type) {
    case 10n: {
      const rest = trimChartSuffix(trimPrefix(e.ID, 'ef-score_get_by_trigger-'));
      const first = rest.indexOf('-tg-');
      const last = rest.lastIndexOf('-');
      p.category = rules.soloCatScore;
      p.ratePermille = parsedValue(rest.slice(0, first));
      p.altTriggerID = rest.slice(first + 1, last);
      p.altRatePermille = parsedValue(rest.slice(last + 1));
      if (first < 0 || !p.altTriggerID || p.ratePermille <= 0n || p.altRatePermille <= 0n) {
        throw invalid('SkillEfficacy', 'malformed trigger score efficacy ' + e.ID);
      }
      const trigger = master.Triggers.get(p.altTriggerID);
      if (!trigger) throw invalid('SkillTrigger', 'missing score_get_by_trigger target ' + p.altTriggerID);
      validateSoloTrigger(trigger, master);
      return p;
    }
    case 36n:
    case 68n: {
      p.category = rules.soloCatScore;
      const byStatus = e.Type === 36n;
      const prefix = byStatus ? 'ef-score_get_by_status_effect_type_grade-' : 'ef-score_get_by_character_count-';
      const rest = trimChartSuffix(trimPrefix(e.ID, prefix));
      const end = rest.lastIndexOf('-');
      const token = end >= 0 ? rest.slice(0, end) : '';
      p.ratePermille = parsedValue(rest.slice(end + 1));
      if (byStatus) {
        p.statusToken = token.replaceAll('-', '_');
        p.fromStatus = rules.soloStatusTokens.get(p.statusToken) ?? 0;
        if (!p.fromStatus || p.ratePermille <= 0n) throw invalid('SkillEfficacy', 'malformed status grade score efficacy ' + e.ID);
      } else {
        if (!token || p.ratePermille <= 0n) throw invalid('SkillEfficacy', 'malformed character count score efficacy ' + e.ID);
        if (!master.CharacterGroups.get(token)?.size) throw invalid('CharacterGroup', 'missing or empty CharacterGroup ' + token);
        p.charGroupToken = token;
      }
      return p;
    }
    case 70n:
      if (!p.hasTarget) throw invalid('SkillTarget', 'score_ratio requires non-empty SkillTargetID ' + e.ID);
      p.category = rules.soloCatScore;
      p.ratePermille = amountBeforeTarget(e.ID, 'ef-score_get_by_score_ratio-');
      if (p.ratePermille <= 0n) throw invalid('SkillEfficacy', 'malformed score_ratio efficacy ' + e.ID);
      return p;
    case 23n: {
      requireTarget('fixed stamina recovery');
      p.category = rules.soloCatFixedRecovery;
      const prefix = 'スタミナを';
      const start = e.Description.indexOf(prefix);
      if (start >= 0) {
        const rest = e.Description.slice(start + prefix.length);
        const end = rest.indexOf('回復');
        if (end > 0) p.amount = decimalInt64(rest.slice(0, end)) ?? 0n;
      }
      if (p.amount <= 0n) p.amount = amountBeforeTarget(e.ID, 'ef-fix_stamina_recovery-');
      if (p.amount <= 0n) throw invalid('SkillEfficacy', 'missing recovery amount in ' + e.ID);
      return p;
    }
    case 35n:
      requireTarget('ratio stamina recovery');
      p.category = rules.soloCatRatioRecovery;
      p.ratePermille = amountBeforeTarget(e.ID, 'ef-target_stamina_recovery-');
      if (p.ratePermille <= 0n) throw invalid('SkillEfficacy', 'missing recovery rate in ' + e.ID);
      return p;
    case 52n:
    case 51n: {
      const transfer = e.Type === 52n;
      requireTarget(transfer ? 'strength transfer' : 'strength_effect_erasing');
      p.category = transfer ? rules.soloCatTransferStatus : rules.soloCatEraseStatus;
      const rest = trimPrefix(e.ID, transfer ? 'ef-strength_effect_assignment-' : 'ef-strength_effect_erasing-');
      const end = rest.indexOf('-target-');
      p.statusToken = end > 0 ? rest.slice(0, end) : '';
      p.fromStatus = rules.soloStatusTokens.get(p.statusToken) ?? 0;
      if (!p.fromStatus) throw invalid('SkillEfficacy', 'unknown ' + (transfer ? 'transfer' : 'erasing') + ' status token in ' + e.ID);
      return p;
    }
    case 72n: {
      requireTarget('status_effect_change');
      p.category = rules.soloCatStatusChange;
      const rest = trimPrefix(e.ID, 'ef-status_effect_change-' + e.SkillTargetID + '-');
      const dash = rest.indexOf('-');
      const to = dash >= 0 ? rest.slice(dash + 1) : '';
      p.fromStatus = dash >= 0 ? rules.soloStatusTokens.get(rest.slice(0, dash)) ?? 0 : 0;
      p.toStatus = rules.soloStatusTokens.get(to) ?? 0;
      if (!p.fromStatus || !p.toStatus) throw invalid('SkillEfficacy', 'unknown status_effect_change tokens in ' + e.ID);
      if (!rules.soloMechByStatus.has(p.toStatus)) throw unsupported('SkillEfficacy', 'unsupported status_effect_change target token ' + to);
      return p;
    }
    case 113n:
      requireTarget('strength_effect_count_limit_increase');
      p.amount = interactionAmount(e.ID, 'ef-score_get_by_strength_effect_count_limit_increase-');
      if (p.amount <= 0n) throw invalid('SkillEfficacy', 'missing positive limit increase in ' + e.ID);
      break;
    case 63n:
    case 71n:
    case 74n:
    case 105n:
      requireTarget('battle debuff');
      break;
  }
  requireTarget('status efficacy');
  const mechanism = rules.soloStatusMechanisms.get(e.Type);
  if (!mechanism) throw unsupported('live-state-general-solo-v1', 'unknown SkillEfficacy type ' + e.Type);
  p.category = rules.soloCatStatus;
  p.mech = mechanism;
  p.duration = soloDuration(e);
  return p;
}

export function parseSoloEfficacy(e: OpeningEfficacy, master: SoloMasterTables): SoloParsedEfficacy {
  return parseEfficacyForLive(e, master, false);
}

export function parseEfficacyForLive(e: OpeningEfficacy, master: SoloMasterTables, isBattle: boolean): SoloParsedEfficacy {
  const p = parseEfficacy(e, master);
  if (!isBattle && p.hasTarget && p.target.IsOpponent) p.category = rules.soloCatOpponentNoop;
  return p;
}

export function parseBattleEfficacy(e: OpeningEfficacy, master: SoloMasterTables): SoloParsedEfficacy {
  return parseEfficacy(e, master);
}

export function computeSoloStatusValue(effect: OpeningStatusEffect, unit1: bigint): void {
  const grade = effect.Grade;
  const i64 = (v: bigint) => BigInt.asIntN(64, v);
  effect.Value = i64(unit1 * grade);
  switch (effect.SkillEfficacyType) {
    case 109n: effect.Value2 = i64(2n * grade); break;
    case 21n: {
      const alt = i64(20n + 3n * grade);
      const linear = i64(7n * grade);
      effect.Value2 = linear < alt ? linear : alt;
      if (grade === 9n) effect.Value2 = 48n;
      break;
    }
    case 93n: effect.Value = 125n; break;
    case 100n: effect.Value2 = 35n; break;
    case 28n: {
      const denom = i64(3n * (5000n - effect.Value));
      effect.Value2 = effect.Value > 0n && denom > 0n ? i64(1000n * effect.Value + denom / 2n) / denom : i64(4n * grade - 3n);
      break;
    }
    case 104n: effect.Value2 = 18n; break;
    case 37n:
    case 102n: effect.Value2 = i64(3n * effect.Value) / 4n; break;
    case 38n: effect.Value2 = i64(15n * grade); break;
    case 56n:
    case 57n:
    case 58n: effect.Value2 = i64(10n * grade); break;
  }
}
