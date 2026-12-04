import type { OpeningTarget, PlainSkillDetailTrigger, SoloMasterTables, SoloTriggerContext } from './records.ts';
import type { SoloState } from './soloState.ts';
import { decimalInt64, invalid, unsupported } from './masterErrors.ts';
import { soloStatusTokens } from './statusRules.ts';

const moodTypes = new Map([
  ['tg-mood_type-black_heart', 1n], ['tg-mood_type-black_diamond', 2n],
  ['tg-mood_type-black_spade', 3n], ['tg-mood_type-black_club', 4n],
  ['tg-mood_type-white_heart', 5n], ['tg-mood_type-white_diamond', 6n],
  ['tg-mood_type-white_spade', 7n], ['tg-mood_type-white_club', 8n],
]);

export function teamRange(team: number): number {
  return team === 1 ? 5 : 0;
}

function afterPrefix(id: string, prefix: string): string {
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function trailingInt(id: string): bigint | undefined {
  const dash = id.lastIndexOf('-');
  return dash >= 0 ? decimalInt64(id.slice(dash + 1)) : undefined;
}

function parameters(id: string, prefix: string): [bigint, bigint] | undefined {
  const rest = afterPrefix(id, prefix);
  const dash = rest.indexOf('-');
  if (dash < 0) return undefined;
  const first = decimalInt64(rest.slice(0, dash));
  const second = decimalInt64(rest.slice(dash + 1));
  if (first === undefined || second === undefined) return undefined;
  return [first, second];
}

function statusGrade(id: string): [number, bigint] {
  const rest = afterPrefix(id, 'tg-someone_status_effect_grade_higher_');
  const dash = rest.lastIndexOf('-');
  const grade = decimalInt64(rest.slice(dash + 1).trim());
  if (dash <= 0 || grade === undefined) return [0, 0n];
  return [soloStatusTokens.get(rest.slice(0, dash).trim()) ?? 0, grade];
}

const numberTriggers = new Map<bigint, string>([
  [3n, 'combo'], [33n, 'combo_less_equal'], [12n, 'stamina_lower'],
  [13n, 'stamina_higher'], [14n, 'someone_stamina_lower'], [15n, 'fan_engage_higher'],
]);

export function validateSoloTrigger(tr: PlainSkillDetailTrigger, _master: SoloMasterTables): void {
  const { ID: id, Type: type } = tr;
  if (!id) throw invalid('SkillTrigger', 'empty SkillTrigger id');
  const numeric = numberTriggers.get(type);
  if (numeric) {
    const prefix = 'tg-' + numeric + '-';
    const value = id.startsWith(prefix) ? decimalInt64(id.slice(prefix.length)) : undefined;
    if (value === undefined || value < 0n || (type >= 12n && type <= 14n && value > 100n)) {
      throw invalid('SkillTrigger', 'malformed ' + numeric + ' trigger ' + id);
    }
    return;
  }
  switch (type) {
    case 1n: case 2n: case 5n: case 6n: case 7n: case 8n: case 9n: case 16n:
    case 19n: case 20n: case 21n: case 22n: case 23n: case 26n: case 28n: case 29n: case 37n: case 43n:
      return;
    case 4n:
      if (!id.startsWith('tg-more_than_character_count-') || !tr.CharacterIDs.length) throw invalid('SkillTrigger', 'malformed character count trigger ' + id);
      if ((trailingInt(id) ?? 0n) <= 0n) throw invalid('SkillTrigger', 'missing character count threshold in ' + id);
      return;
    case 10n:
    case 11n: {
      const prefix = type === 10n ? 'tg-status-' : 'tg-someone_status-';
      if (!id.startsWith(prefix) || !soloStatusTokens.has(id.slice(prefix.length))) {
        throw invalid('SkillTrigger', 'unknown status token in trigger ' + id);
      }
      return;
    }
    case 17n:
      if (!moodTypes.has(id)) throw unsupported('live-state-general-solo-v1', 'unknown MoodType trigger ' + id);
      return;
    case 18n:
      if (!id.startsWith('tg-music-') || id === 'tg-music-') throw invalid('SkillTrigger', 'malformed music trigger ' + id);
      return;
    case 41n: {
      const [status, grade] = statusGrade(id);
      if (!id.startsWith('tg-someone_status_effect_grade_higher_') || !status || grade <= 0n) {
        throw invalid('SkillTrigger', 'malformed status_effect_grade_higher trigger ' + id);
      }
      return;
    }
    default:
      throw unsupported('live-state-general-solo-v1', `unknown SkillTrigger type ${type} (${id})`);
  }
}

export function validateSoloTarget(target: OpeningTarget): void {
  const { ID: id, Type: type, IsOpponent: opponent } = target;
  if (!id) throw invalid('SkillTarget', 'empty SkillTarget id');
  const side = opponent ? 'opponent target ' : 'target ';
  const fail = (message: string) => invalid('SkillTarget', message + id);
  if (type === (opponent ? 23n : 14n) || type === (opponent ? 38n : 35n)) {
    const role = type === 23n || type === 14n;
    const name = (role ? (opponent ? 'opponent_character_type' : 'character_type') :
      (opponent ? 'opponent_stamina_less_than_equal' : 'stamina_more_than_equal'));
    const prefix = 'target-' + name + '-';
    if (!id.startsWith(prefix)) throw fail('malformed ' + (type === 38n ? 'opponent_stamina' : name) + ' target ');
    const pair = parameters(id, prefix);
    if (!pair || pair[0] <= 0n || (role ? pair[1] <= 0n : pair[1] < 0n || pair[1] > 100n)) {
      throw fail('invalid parameters in ' + side);
    }
    return;
  }
  if (opponent) {
    switch (type) {
      case 22n: case 24n: case 25n: return;
      case 26n: case 27n: case 28n: case 31n:
        if ((trailingInt(id) ?? 0n) <= 0n) throw fail('missing positive count in opponent target ');
        return;
    }
  } else {
    switch (type) {
      case 1n: case 2n: case 3n: case 15n: return;
      case 13n:
        if (id === 'target-trigger') return;
        if (!id.startsWith('target-trigger-')) throw fail('malformed trigger target ');
        if ((trailingInt(id) ?? 0n) <= 0n) throw fail('missing positive count in trigger target ');
        return;
      case 12n: {
        const rest = afterPrefix(id, 'target-status-');
        const dash = rest.lastIndexOf('-');
        if (!id.startsWith('target-status-') || dash <= 0) throw fail('malformed status target ');
        if (!soloStatusTokens.has(rest.slice(0, dash)) || (decimalInt64(rest.slice(dash + 1)) ?? 0n) <= 0n) {
          throw fail('unknown status or count in target ');
        }
        return;
      }
      case 4n: case 6n: case 8n: case 10n: case 11n:
      case 16n: case 17n: case 18n: case 19n: case 20n: case 21n:
        if ((trailingInt(id) ?? 0n) <= 0n) throw fail('missing positive count in target ');
        return;
    }
  }
  throw unsupported('live-state-general-solo-v1', `unknown ${opponent ? 'opponent ' : ''}SkillTarget type ${type} (${id})`);
}

function staminaRatio(cur: bigint, max: bigint, pct: bigint, higher: boolean): boolean {
  if (max <= 0n || cur < 0n) return false;
  const whole = max / 100n * pct;
  const remainder = max % 100n * pct;
  return higher ? cur >= whole + (remainder + 99n) / 100n : cur <= whole + remainder / 100n;
}

function slotsOf(team: number): number[] {
  const base = teamRange(team);
  return [base, base + 1, base + 2, base + 3, base + 4];
}

export function evaluateSoloTrigger(
  tr: PlainSkillDetailTrigger, ctx: SoloTriggerContext, state: SoloState, master: SoloMasterTables,
): [boolean, number[]] {
  if (!tr.ID) return [true, []];
  const { ActorSlot: actor, ActorTeam: team, Phase: phase, MainActorSlot: main, ChartType: chart } = ctx;
  const sameTeamMain = main >= 0 && Math.trunc(main / 5) === team;
  const mainMatch = (condition: boolean): [boolean, number[]] => condition ? [true, [main + 1]] : [false, []];
  const matching = (test: (slot: number) => boolean): [boolean, number[]] => {
    const result = slotsOf(team).filter(test).map((slot) => slot + 1);
    return [result.length > 0, result];
  };
  const threshold = () => trailingInt(tr.ID) ?? 0n;
  const stamina = (slot: number, higher: boolean) =>
    staminaRatio(state.cards[slot].Stamina, state.maxStamina[slot], threshold(), higher);
  switch (tr.Type) {
    case 1n: return [phase === 'post_main' || phase === 'pre_main' || phase === 'detail', []];
    case 2n: return [ctx.ChartIndex === 0 && (phase === 'pre_main' || phase === 'opening'), []];
    case 3n: return [state.combos[team] >= threshold(), []];
    case 33n: return [state.combos[team] <= threshold(), []];
    case 4n: {
      const need = threshold() > 0n ? threshold() : 1n;
      if (!tr.CharacterIDs.length) return [need <= 1n, []];
      const count = slotsOf(team).filter((s) => tr.CharacterIDs.includes(ctx.DeckCharacterIDs[s])).length;
      return [BigInt(count) >= need, []];
    }
    case 5n: return mainMatch(phase === 'pre_main' && chart === 2n && sameTeamMain);
    case 6n: return mainMatch(phase === 'pre_main' && chart === 3n && sameTeamMain);
    case 7n: return mainMatch((phase === 'detail' || phase === 'pre_main') && actor >= 0 && main === actor && ctx.MainCritical);
    case 8n: return mainMatch((phase === 'detail' || phase === 'pre_main') && ctx.MainCritical && sameTeamMain);
    case 9n: {
      if (phase === 'detail') return [ctx.MainCritical, []];
      return [phase !== 'after_opp_active' && (state.isBattle ? ctx.TeamCritical[team] : ctx.AnyCriticalOnChart), []];
    }
    case 10n: {
      const status = soloStatusTokens.get(afterPrefix(tr.ID, 'tg-status-')) ?? 0;
      return actor >= 0 && state.hasProjectedStatus(actor, status) ? [true, [actor + 1]] : [false, []];
    }
    case 11n: {
      const status = soloStatusTokens.get(afterPrefix(tr.ID, 'tg-someone_status-')) ?? 0;
      return matching((slot) => state.hasProjectedStatus(slot, status));
    }
    case 12n: case 13n: return [actor >= 0 && stamina(actor, tr.Type === 13n), []];
    case 14n: return matching((slot) => stamina(slot, false));
    case 15n: return [ctx.FanEngagePermille[team] >= BigInt.asIntN(64, threshold() * 10n), []];
    case 16n: return [actor >= 0 && actor % 5 === 0, []];
    case 17n: return [ctx.MoodType > 0n && ctx.MoodType === moodTypes.get(tr.ID), []];
    case 18n: return [ctx.MusicID === afterPrefix(tr.ID, 'tg-music-'), []];
    case 19n: return [actor >= 0 && state.hasAnyStatusInSet(actor, master.WeaknessSt), []];
    case 20n: return matching((slot) => state.hasAnyStatusInSet(slot, master.WeaknessSt));
    case 21n: case 22n: case 23n: return [actor >= 0 && ctx.Lanes[actor % 5] === [2n, 1n, 3n][Number(tr.Type - 21n)], []];
    case 26n: {
      const recovered = state.isBattle ? ctx.TeamRecovered[team] : ctx.AnyRecoveredOnChart;
      return phase !== 'after_opp_active' && recovered ? [true, [...ctx.RecoveredSlots[team]]] : [false, []];
    }
    case 28n: return [actor >= 0 && actor % 5 === 3, []];
    case 29n: return [actor >= 0 && actor % 5 === 4, []];
    case 37n: return [phase === 'pre_main' && chart === 3n && actor >= 0 && actor === main, []];
    case 41n: {
      const [status, grade] = statusGrade(tr.ID);
      return status ? matching((s) => state.projectedStatusGrade(s, status) >= grade) : [false, []];
    }
    case 43n: return mainMatch(state.isBattle && phase === 'after_opp_active' && chart === 2n && main >= 0 && !sameTeamMain);
    default: return [false, []];
  }
}

const neighbors = [[2, 3], [1, 4], [1, 5], [2], [3]];

export function selectSoloTargetSlots(
  target: OpeningTarget, actorSlot: number, ctx: SoloTriggerContext, state: SoloState,
  triggerMatchedSlots: number[],
): number[] {
  const { IsOpponent: opponent, Type: type, ID: id } = target;
  if (opponent && !state.isBattle) return [];
  const team = opponent ? 1 - ctx.ActorTeam : ctx.ActorTeam;
  const slots = slotsOf(team);
  const base = slots[0];
  const limit = () => Number(trailingInt(id) ?? 0n);
  const match = (predicate: (slot: number) => boolean, count = limit()) => {
    const found = slots.filter(predicate).map((slot) => slot + 1);
    return count > 0 ? found.slice(0, count) : found;
  };
  const ranked = (score: (slot: number) => bigint, desc: boolean) =>
    slots.sort((a, b) => {
      const va = score(a), vb = score(b);
      if (va === vb) return a - b;
      return (va > vb) === desc ? -1 : 1;
    }).slice(0, limit()).map((slot) => slot + 1);
  let out: number[];
  if (opponent) {
    switch (type) {
      case 22n: out = [base + 1]; break;
      case 23n: {
        const pair = parameters(id, 'target-opponent_character_type-');
        out = pair ? match((s) => ctx.DeckCharacterRoles[s] === pair[0], Number(pair[1])) : [];
        break;
      }
      case 24n: return slots.map((s) => s + 1);
      case 25n: out = actorSlot < 0 ? [] : [base + actorSlot % 5 + 1]; break;
      case 26n: case 27n: case 28n:
        out = match((s) => ctx.DeckInnateAttrs[s] === [1, 0, 2][Number(type - 26n)]);
        break;
      case 31n: out = match((s) => ctx.Lanes[s % 5] === 1n); break;
      case 38n: {
        const pair = parameters(id, 'target-opponent_stamina_less_than_equal-');
        out = pair ? match((s) => staminaRatio(state.cards[s].Stamina, state.maxStamina[s], pair[1], false), Number(pair[0])) : [];
        break;
      }
      default: return [];
    }
    return out;
  }
  switch (type) {
    case 1n: return actorSlot < 0 ? [] : [actorSlot + 1];
    case 2n: return slots.map((s) => s + 1);
    case 3n: return [base + 1];
    case 15n: return actorSlot < 0 ? [] : neighbors[actorSlot % 5].map((n) => base + n);
    case 13n: return triggerMatchedSlots.slice(0, id === 'target-trigger' || limit() <= 0 ? 1 : limit());
    case 14n: {
      const pair = parameters(id, 'target-character_type-');
      return pair ? match((s) => ctx.DeckCharacterRoles[s] === pair[0], Number(pair[1])) : [];
    }
    case 16n: case 17n: case 18n: return match((s) => ctx.DeckInnateAttrs[s] === [1, 0, 2][Number(type - 16n)]);
    case 19n: case 20n: case 21n: return match((s) => ctx.Lanes[s % 5] === [2n, 1n, 3n][Number(type - 19n)]);
    case 4n: case 6n: case 8n: {
      const key = (['Dance', 'Vocal', 'Visual'] as const)[Number((type - 4n) / 2n)];
      return ranked((s) => state.cards[s][key], true);
    }
    case 10n: case 11n: return ranked((s) => state.cards[s].Stamina, type === 10n);
    case 12n: {
      const rest = afterPrefix(id, 'target-status-');
      const dash = rest.lastIndexOf('-');
      if (dash <= 0) return [];
      const status = soloStatusTokens.get(rest.slice(0, dash)) ?? 0;
      return match((s) => state.hasProjectedStatus(s, status));
    }
    case 35n: {
      const pair = parameters(id, 'target-stamina_more_than_equal-');
      return pair ? match((s) => staminaRatio(state.cards[s].Stamina, state.maxStamina[s], pair[1], true), Number(pair[0])) : [];
    }
    default: return [];
  }
}
