import type { Input } from '../input.ts';
import { signedValue, type LiveInteger } from '../score64.ts';
import type { LiveChart, LiveResult, LiveSkill, LiveUserInfo } from '../types.ts';
import type { BattleLiveResult, SoloCardSnapshot, SoloLiveResult, SoloSkillResult } from './records.ts';

function cardStatus(card: SoloCardSnapshot) {
  return {
    CardIndex: card.CardIndex, Stamina: signedValue(card.Stamina), Dance: signedValue(card.Dance),
    Vocal: signedValue(card.Vocal), Visual: signedValue(card.Visual),
    SkillStatuses: card.SkillStatuses.map(skill => ({
      SkillIndex: skill.SkillIndex, CoolTime: Number(skill.CoolTime), RemainCount: Number(skill.RemainCount),
    })),
    Effects: card.Effects.map(effect => ({
      StatusType: effect.StatusType, SkillEfficacyType: Number(effect.SkillEfficacyType),
      Value: signedValue(effect.Value), Value2: signedValue(effect.Value2), Grade: Number(effect.Grade),
      MaxGrade: Number(effect.MaxGrade), LimitBreakMaxGrade: Number(effect.LimitBreakMaxGrade),
      RemainEffectedChartCount: effect.RemainingCharts, StatusReasons: effect.StatusReasons,
    })),
  };
}

export function liveReport(input: Input, result: SoloLiveResult | BattleLiveResult): LiveResult<LiveInteger> {
  const users: LiveUserInfo<LiveInteger>[] = structuredClone(input.Users);
  const scores = 'TotalScore' in result ? [result.TotalScore] : result.UserScores;
  const recorded = users.map(() => 0n);
  const summaries = users.map((user, team) => {
    const values = result.CardScores.slice(team * 5, team * 5 + 5);
    if (values.reduce((a, b) => a + b, 0n) !== scores[team]) throw new Error('Card and team scores differ');
    const summary = {
      Score: signedValue(scores[team]), CriticalCount: 0, HitCount: 0, MissCount: 0, MaxComboCount: 0,
      CardResults: user.UserDeck!.Cards!.map((card, i) => ({ CardId: card.CardId, TotalScore: signedValue(values[i]) })),
    };
    user.UserResult = summary;
    return summary;
  });
  const userStatuses = (values: bigint[], combos: bigint[]) => users.map((_, i) => ({
    UserIndex: i + 1, TotalScore: signedValue(values[i] ?? 0n), CurrentComboCount: Number(combos[i] ?? 0n),
  }));
  let order = 0;
  function countEvent(index: number, score: bigint, critical: boolean) {
    if (index < 1 || index > users.length * 5) {
      if (score) throw new Error('A stage bonus cannot own a score');
      return;
    }
    const team = Math.floor((index - 1) / 5);
    recorded[team] += score;
    if (critical) summaries[team].CriticalCount++;
  }
  function skillEvent(s: SoloSkillResult): LiveSkill<LiveInteger> {
    countEvent(s.CardIndex, s.Score, s.Critical);
    return {
      Order: ++order, CardIndex: s.CardIndex, SkillIndex: s.SkillIndex, Activated: s.Activated,
      Stamina: signedValue(s.StaminaFee), Score: signedValue(s.Score), IsCritical: s.Critical, IsComboBreak: s.IsComboBreak,
      Details: s.Details.map(d => ({
        EfficacyIndex: d.EfficacyIndex, Value: signedValue(d.Value), StatusType: d.StatusType, TargetCardIndexes: d.TargetSlots,
        EffectiveChartCount: d.EffectiveChartCount, TargetCardInfos: d.TargetCardInfos.map(t => ({
          TargetCardIndex: t.TargetCardIndex, Value: signedValue(t.Value),
        })),
      })),
      CardStatuses: s.Cards.map(cardStatus), UserStatuses: userStatuses(s.UserScores, s.UserCombos),
    };
  }

  const charts: LiveChart<LiveInteger>[] = result.Charts.map(c => {
    const values = 'TotalScore' in c ? [c.TotalScore] : c.UserScores;
    const combos = 'Combo' in c ? [c.Combo] : c.Combos;
    const passives = c.Passives.filter(p => p.Phase === 'pre_main' && !p.BeforeBeatCardIndex).map(skillEvent);
    const beats = c.Beats.map(b => {
      for (const p of c.Passives) if (p.BeforeBeatCardIndex === b.CardIndex) passives.push(skillEvent(p));
      countEvent(b.CardIndex, b.Score, b.Critical);
      return { Order: ++order, CardIndex: b.CardIndex, Score: signedValue(b.Score), IsCritical: b.Critical };
    });
    let main: LiveSkill<LiveInteger> | undefined;
    if (c.ChartType !== 1n) {
      main = c.MainSkill ? skillEvent(c.MainSkill) : {
        Order: ++order, Activated: false, Stamina: signedValue(c.MainStaminaFee), IsComboBreak: c.MainComboBreak, Score: 0,
        CardStatuses: c.MainCards.map(cardStatus), UserStatuses: userStatuses(c.MainUserScores, c.MainUserCombos),
      };
      main.Failures = c.Failures;
      if (c.MainSkill?.Activated) summaries[Math.floor((c.MainSkill.CardIndex - 1) / 5)].HitCount++;
      for (const failure of c.Failures) summaries[Math.floor((failure.CardIndex - 1) / 5)].MissCount++;
    }
    for (const p of c.Passives) if (p.Phase !== 'pre_main' && !p.BeforeBeatCardIndex) passives.push(skillEvent(p));
    for (let i = 0; i < users.length; i++) {
      if (recorded[i] !== values[i]) throw new Error('Event and chart scores differ at chart ' + c.ChartNumber);
      summaries[i].MaxComboCount = Math.max(summaries[i].MaxComboCount, Number(combos[i]));
    }
    return {
      Number: Number(c.ChartNumber), ChartType: Number(c.ChartType), AttributeType: Number(c.AttributeType),
      CardStatuses: c.Cards.map(cardStatus), UserStatuses: userStatuses(values, combos),
      ActivatedPassiveSkills: passives, ActivatedSkill: main, Beats: beats,
    };
  });
  if (scores.some((score, i) => score !== recorded[i])) throw new Error('Event and final scores differ');
  return {
    UserInfos: users, PreChart: { CardStatuses: result.OpeningCards.map(cardStatus), UserStatuses: userStatuses([], []) },
    ActivatedPassiveSkills: [], Charts: charts, TotalAudienceAmount: Number(result.TotalAudience),
    Cleared: result.Cleared, IsDisplayDetailAvailable: true,
  };
}
