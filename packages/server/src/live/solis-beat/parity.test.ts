import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { photoFitsCharacter } from '../equipment.ts';
import type { PreparedLiveInput } from '../input.ts';
import { emptyCardData } from '../legacy/engine.ts';
import { prepareSolisBeat, simulate } from './engine.ts';
import { simulateBattleLive } from './battle.ts';
import { GoRand } from './random.ts';
import { staminaScoreRate } from './scoreMath.ts';
import { newSkillScoreAdvantage, type BattleLiveInput, type SoloLiveInput, type SoloMasterTables, type UserPhoto } from './records.ts';
import { evaluateSoloLive } from './solo.ts';
import { decodeRecord, encodeRecord } from './wire.ts';

const master = decodeRecord<SoloMasterTables>('SoloMasterTables', {
  Quests: { stage: {
    id: 'stage', musicChartPatternId: 'chart', position1AttributeType: 2,
    beatVocalWeightPermil: 1000, activeSkillWeightPermil: 1000, maxCapacity: 100,
  } },
  MusicCharts: { chart: [{ number: 1, type: 1 }, { number: 2, type: 2, position: 1 }, { number: 3, type: 1 }] },
  Skills: { active: {
    id: 'active', categoryType: 2,
    levels: [{ level: 1, probabilityPermil: 1000, stamina: 3, skillDetails: [{ efficacyId: 'score-1270' }] }],
  } },
  Efficacies: { 'score-1270': { id: 'score-1270', type: 1 } },
});

function match(size: number) {
  return {
    quest_id: 'stage', beat_rate_permille: 128, total_audience_amount: 100, rng_seed: 127,
    cards: Array.from({ length: size }, (_, i) => ({
      card_index: i + 1, card_id: `unit-${i + 1}`, vocal: 300 - i * 7, stamina: 80, technique: 40 + i,
      static_flat_beat_add: i === 0 ? '9007199254740993' : '0',
      skills: i % 5 === 0 ? [{ skill_id: 'active', skill_level: 1, status: { skillIndex: 1 } }] : [],
    })),
  };
}

// SHA-256 of the entire report from encoding/json.Marshal in SolisBeatEngine 16b37f2.
function digest(type: string, report: unknown): string {
  return createHash('sha256').update(JSON.stringify(encodeRecord(type, report))).digest('hex');
}

test('solo beats, active skill, and int64 scores agree with Go', () => {
  const input = decodeRecord<SoloLiveInput>('SoloLiveInput', match(5));
  const report = evaluateSoloLive(input, master);
  assert.equal(report.TotalScore, 18_014_398_509_482_742n);
  assert.equal(report.CardScores[0], 18_014_398_509_482_458n);
  assert.equal(digest('SoloLiveResult', report), '1d37faa64b834aa76d200dc680c8ffb8ae602951e717d3d23f0f7e567740e557');
});

test('two teams contest an active slot and retain separate score ledgers', () => {
  const input = decodeRecord<BattleLiveInput>('BattleLiveInput', match(10));
  const report = simulateBattleLive(input, master);
  assert.deepEqual(report.UserScores, [18_014_398_509_482_740n, 321n]);
  assert.equal(digest('BattleLiveResult', report), '6f23513c82a155e6224332b60ea89db5071b1430f1234eba0f21f0762e5e7a21');
});

test('Battle scoring applies a nonzero candidate vector to all ten cards', () => {
  const stage = structuredClone(master);
  stage.Quests.get('stage')!.AudienceAdvantageID = 'attendance';
  stage.AudienceAdv = [[0n, 1000n], [1n, 1200n], [5n, 2000n], [10n, 3000n]].map(([seats, rate]) =>
    newSkillScoreAdvantage({ ID: 'attendance', AudienceAmount: seats, AdvantagePermille: rate }));
  const mixed = [0n, 1n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n];
  function scores(candidate?: bigint, vector?: bigint[]) {
    const input = decodeRecord<BattleLiveInput>('BattleLiveInput', match(10));
    input.Cards[0].StaticFlatBeatAdd = 0n;
    input.Cards[0].ScoreAudienceCandidate = candidate;
    if (vector) input.CardCandidates = vector;
    return simulateBattleLive(input, stage).UserScores;
  }
  // Team totals from SolisBeatEngine aac3bd4 for the same fixed-seed match.
  assert.deepEqual(scores(), [2273n, 971n]);
  assert.deepEqual(scores(0n), [1331n, 971n]);
  assert.deepEqual(scores(8n), [1802n, 971n]);
  assert.deepEqual(scores(8n, Array(10).fill(0n)), [1802n, 971n]);
  assert.deepEqual(scores(8n, mixed), [769n, 321n]);
  assert.deepEqual(scores(undefined, mixed), [769n, 321n]);
});

test('a 31-bit draw and a 63-bit draw advance the same seeded stream as Go', () => {
  const random = new GoRand(127n);
  assert.equal(random.intn(200), 30);
  assert.equal(random.int63n(1_000_000n), 24339n);
});

test('paid stamina preserves the reference rounding at high skill rates', () => {
  assert.equal(staminaScoreRate(9_007_199_254_740_993n, 1061n), 9_650_969_676_329_458n);
});

function serviceInput(): PreparedLiveInput {
  const cards = Array.from({ length: 5 }, (_, i) => ({ Index: i + 1, CardId: 'card-' + i }));
  return {
    Quest: { Id: 'first' }, Setting: {}, Chart: [], Pressure: {}, music: { Id: 'music' },
    Users: [{ UserDeck: { Cards: cards } }], Cards: new Map(cards.map(c => [c.Index, emptyCardData()])),
    Skills: new Map(), Efficacies: new Map(), Triggers: new Map(), Targets: new Map(),
    AudienceAdvantages: [], ComboAdvantages: [], StaminaConsumption: [], referenceChart: [],
    characters: [], advantage: null, Seed: 1n,
  };
}

test('each service match owns its master tables', () => {
  const input = serviceInput();
  const first = prepareSolisBeat(input);
  const second = prepareSolisBeat({ ...input, Quest: { Id: 'second' } });
  assert.deepEqual([...first.master.Quests.keys()], ['first']);
  assert.deepEqual([...second.master.Quests.keys()], ['second']);
});

function exerciseInput() {
  const input = serviceInput();
  input.Quest = {
    Id: 'qt-exercise-basic-01', AreaId: 'area-exercise', MusicId: 'music', MusicChartPatternId: 'chart',
    MentalThreshold: 1, BeatVocalWeightPermil: 1000,
  };
  input.Chart = [{ Type: 1, Number: 1 }, { Type: 1, Number: 2 }];
  input.Seed = 240n;
  input.BeatScoreCoefficientPermil = 57;
  input.DisableBaseCriticalRate = true;
  for (const card of input.Users[0].UserDeck!.Cards!) {
    card.Vocal = 1000;
    card.Technique = 100;
    card.Mental = 100;
  }
  return input;
}

test('Exercise alone uses the lesson coefficient and can suppress natural criticals', () => {
  const input = exerciseInput();
  const lesson = prepareSolisBeat(input);
  assert.equal(lesson.input.BeatRatePermille, 57n);
  assert.equal(lesson.input.RNGSeed, 240n);
  const report = simulate(input, lesson);
  assert.deepEqual(simulate(input), report);
  assert.equal(report.UserInfos?.[0].UserResult?.CriticalCount, 0);
  assert.ok(report.UserInfos?.[0].UserDeck?.Cards?.every(c => c.Technique === 100));
  assert.ok(report.Charts?.every(chart => chart.Beats?.every(b => Number(b.Score) >= 54 && Number(b.Score) <= 59)));
  const later = simulate({ ...input, DisableBaseCriticalRate: false });
  assert.ok(Number(later.UserInfos?.[0].UserResult?.CriticalCount) > 0);
  const normal = { ...input, Quest: { ...input.Quest, AreaId: 'area-main', Id: 'qt-main' } };
  assert.deepEqual(simulate(normal), simulate({ ...normal, DisableBaseCriticalRate: false, BeatScoreCoefficientPermil: 0 }));
  assert.throws(() => prepareSolisBeat({ ...input, BeatScoreCoefficientPermil: 4001 }), /coefficient/);
});

test('a lesson without natural criticals still applies a critical rate buff', () => {
  const input = exerciseInput();
  input.Chart[0] = { Type: 2, Position: 1, Number: 1 };
  input.Users[0].UserDeck!.Cards![0].Skills = [{ Index: 1, SkillId: 'buff', SkillLevel: 1 }];
  input.Skills.set('buff', {
    Id: 'buff', CategoryType: 2, Levels: [{ Level: 1, ProbabilityPermil: 1000, SkillDetails: [{ EfficacyId: 'rate' }] }],
  });
  input.Targets.set('target-self', { Id: 'target-self', Type: 1 });
  input.Efficacies.set('rate', {
    Id: 'rate', Type: 19, Grade: 20, MaxGrade: 20, SkillTargetId: 'target-self', Description: '[8ビート]',
  });
  assert.deepEqual(simulate(input).Charts?.[1].Beats?.map(b => b.IsCritical), [true, false, false, false, false]);
});

test('photo eligibility uses the character on the card and accepts unrestricted photos', () => {
  for (const characterIds of [undefined, [], ['other', 'wearer'], ['other'], ['card-face']]) {
    const photo = decodeRecord<UserPhoto>('UserPhoto', { photoId: 'photo', characterIds });
    const eligible = !characterIds?.length || characterIds.includes('wearer');
    assert.equal(photoFitsCharacter('wearer', photo.CharacterIDs), eligible);
  }
});
