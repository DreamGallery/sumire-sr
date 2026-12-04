// Status coefficients, score categories and status aliases used by the Live simulator.
import { newSoloStatusMechanism, type SoloStatusMechanism } from './records.ts';

export const soloCatScore = 1;
export const soloCatStatus = 2;
export const soloCatFixedRecovery = 3;
export const soloCatRatioRecovery = 4;
export const soloCatWeaknessRecovery = 5;
export const soloCatWeaknessInversion = 6;
export const soloCatExtendDuration = 7;
export const soloCatIncreaseGrade = 8;
export const soloCatCooldownReduce = 9;
export const soloCatCooldownIncrease = 10;
export const soloCatPassiveCooldownReset = 11;
export const soloCatLiveBonusCooldownReduce = 12;
export const soloCatMigrateBeforeActive = 13;
export const soloCatMigrateBeforeSpecial = 14;
export const soloCatTransferStatus = 15;
export const soloCatTransferAllStrength = 16;
export const soloCatStatusChange = 17;
export const soloCatStaminaConsume = 18;
export const soloCatEraseStatus = 19;
export const soloCatEraseAllStrength = 20;
export const soloCatDecreaseGrade = 21;
export const soloCatOpponentNoop = 22;

export const soloStatusMechanisms = new Map<bigint, SoloStatusMechanism>([
  [11n, newSoloStatusMechanism({ statusType: 9, unit1: 50n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [12n, newSoloStatusMechanism({ statusType: 10, unit1: 0n })],
  [13n, newSoloStatusMechanism({ statusType: 1, unit1: 50n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [14n, newSoloStatusMechanism({ statusType: 2, unit1: 50n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [15n, newSoloStatusMechanism({ statusType: 3, unit1: 50n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [16n, newSoloStatusMechanism({ statusType: 4, unit1: 25n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [17n, newSoloStatusMechanism({ statusType: 5, unit1: 100n, defaultMax: 20n, defaultLimitBreak: 21n })],
  [18n, newSoloStatusMechanism({ statusType: 6, unit1: 50n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [19n, newSoloStatusMechanism({ statusType: 7, unit1: 50n, defaultMax: 20n, defaultLimitBreak: 0n })],
  [20n, newSoloStatusMechanism({ statusType: 8, unit1: 50n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [21n, newSoloStatusMechanism({ statusType: 11, unit1: 50n, defaultMax: 10n, defaultLimitBreak: 20n })],
  [28n, newSoloStatusMechanism({ statusType: 1006, unit1: 50n, defaultMax: 20n })],
  [29n, newSoloStatusMechanism({ statusType: 1004, unit1: 0n })],
  [30n, newSoloStatusMechanism({ statusType: 1001, unit1: 50n, defaultMax: 20n })],
  [31n, newSoloStatusMechanism({ statusType: 1002, unit1: 50n, defaultMax: 20n })],
  [32n, newSoloStatusMechanism({ statusType: 1003, unit1: 50n, defaultMax: 20n })],
  [33n, newSoloStatusMechanism({ statusType: 1005, unit1: 50n, defaultMax: 20n })],
  [34n, newSoloStatusMechanism({ statusType: 12, unit1: 30n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [37n, newSoloStatusMechanism({ statusType: 13, unit1: 50n, defaultMax: 10n, defaultLimitBreak: 20n })],
  [38n, newSoloStatusMechanism({ statusType: 14, unit1: 50n, defaultMax: 10n, defaultLimitBreak: 20n })],
  [40n, newSoloStatusMechanism({ statusType: 15, unit1: 100n, defaultMax: 10n })],
  [41n, newSoloStatusMechanism({ statusType: 16, unit1: 100n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [42n, newSoloStatusMechanism({ statusType: 17, unit1: 100n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [56n, newSoloStatusMechanism({ statusType: 18, unit1: 75n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [57n, newSoloStatusMechanism({ statusType: 19, unit1: 75n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [58n, newSoloStatusMechanism({ statusType: 20, unit1: 75n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [59n, newSoloStatusMechanism({ statusType: 21, unit1: 400n, defaultMax: 30n })],
  [60n, newSoloStatusMechanism({ statusType: 22, unit1: 150n, defaultMax: 30n })],
  [61n, newSoloStatusMechanism({ statusType: 23, unit1: 100n, defaultMax: 30n })],
  [62n, newSoloStatusMechanism({ statusType: 24, unit1: 15n, defaultMax: 20n, defaultLimitBreak: 30n })],
  [63n, newSoloStatusMechanism({ statusType: 1007, unit1: 15n, defaultMax: 20n })],
  [64n, newSoloStatusMechanism({ statusType: 25, unit1: 0n })],
  [71n, newSoloStatusMechanism({ statusType: 1008, unit1: 50n, defaultMax: 20n })],
  [74n, newSoloStatusMechanism({ statusType: 1009, unit1: 0n })],
  [75n, newSoloStatusMechanism({ statusType: 26, unit1: 0n })],
  [76n, newSoloStatusMechanism({ statusType: 27, unit1: 50n, capTarget: 1 })],
  [77n, newSoloStatusMechanism({ statusType: 28, unit1: 50n, capTarget: 2 })],
  [78n, newSoloStatusMechanism({ statusType: 29, unit1: 50n, capTarget: 3 })],
  [79n, newSoloStatusMechanism({ statusType: 30, unit1: 50n, capTarget: 5 })],
  [80n, newSoloStatusMechanism({ statusType: 31, unit1: 50n, capTarget: 6 })],
  [81n, newSoloStatusMechanism({ statusType: 32, unit1: 50n, capTarget: 8 })],
  [82n, newSoloStatusMechanism({ statusType: 33, unit1: 100n, capTarget: 11 })],
  [84n, newSoloStatusMechanism({ statusType: 35, unit1: 100n, capTarget: 13 })],
  [85n, newSoloStatusMechanism({ statusType: 36, unit1: 100n, capTarget: 14 })],
  [86n, newSoloStatusMechanism({ statusType: 37, unit1: 50n, capTarget: 16 })],
  [88n, newSoloStatusMechanism({ statusType: 39, unit1: 50n, capTarget: 18 })],
  [89n, newSoloStatusMechanism({ statusType: 40, unit1: 50n, capTarget: 19 })],
  [90n, newSoloStatusMechanism({ statusType: 41, unit1: 50n, capTarget: 20 })],
  [92n, newSoloStatusMechanism({ statusType: 43, unit1: 50n, capTarget: 4 })],
  [93n, newSoloStatusMechanism({ statusType: 44, unit1: 25n, ampTarget: 4 })],
  [94n, newSoloStatusMechanism({ statusType: 45, unit1: 25n, ampTarget: 1 })],
  [95n, newSoloStatusMechanism({ statusType: 46, unit1: 25n, ampTarget: 2 })],
  [96n, newSoloStatusMechanism({ statusType: 47, unit1: 25n, ampTarget: 3 })],
  [97n, newSoloStatusMechanism({ statusType: 48, unit1: 50n, ampTarget: 5 })],
  [98n, newSoloStatusMechanism({ statusType: 49, unit1: 25n, ampTarget: 6 })],
  [99n, newSoloStatusMechanism({ statusType: 50, unit1: 25n, ampTarget: 8 })],
  [100n, newSoloStatusMechanism({ statusType: 51, unit1: 25n, ampTarget: 11 })],
  [101n, newSoloStatusMechanism({ statusType: 52, unit1: 15n, ampTarget: 12 })],
  [102n, newSoloStatusMechanism({ statusType: 53, unit1: 25n, ampTarget: 13 })],
  [103n, newSoloStatusMechanism({ statusType: 54, unit1: 50n, ampTarget: 17 })],
  [104n, newSoloStatusMechanism({ statusType: 55, unit1: 25n, ampTarget: 1006 })],
  [105n, newSoloStatusMechanism({ statusType: 1010, unit1: 25n, ampTarget: 1001 })],
  [108n, newSoloStatusMechanism({ statusType: 56, unit1: 1000n, defaultMax: 1n })],
  [109n, newSoloStatusMechanism({ statusType: 57, unit1: 150n, defaultMax: 20n })],
  [110n, newSoloStatusMechanism({ statusType: 58, unit1: 25n, ampTarget: 14 })],
  [113n, newSoloStatusMechanism({ statusType: 59, unit1: 0n })],
]);

export const soloStatusTokens = new Map<string, number>([
  ['dance_up', 1],
  ['vocal_up', 2],
  ['vocal', 2],
  ['vocal-up', 2],
  ['visual_up', 3],
  ['score_up', 4],
  ['beat_score_up', 5],
  ['active_skill_score_up', 6],
  ['skill_score_up', 6],
  ['critical_rate_up', 7],
  ['critical_bonus_permil_up', 8],
  ['stamina_consumption_reduction', 9],
  ['combo_continuation', 10],
  ['audience_amount_increase', 11],
  ['special_skill_score_up', 12],
  ['skill_success_rate_up', 13],
  ['tension_up', 14],
  ['weakness_effect_prevention', 15],
  ['weakness_effect_reflection', 56],
  ['combo_score_up', 16],
  ['passive_skill_score_up', 17],
  ['vocal_boost', 18],
  ['dance_boost', 19],
  ['visual_boost', 20],
  ['beat_boost', 57],
  ['dance_down', 1001],
  ['vocal_down', 1002],
  ['visual_down', 1003],
  ['skill_impossible', 1004],
  ['stamina_consumption_increase', 1005],
  ['audience_amount_reduction', 1006],
]);

export const soloMechByStatus = new Map<number, { effType: bigint; mech: SoloStatusMechanism }>();
for (const [effType, mech] of soloStatusMechanisms) {
  const previous = soloMechByStatus.get(mech.statusType);
  if (!previous || effType < previous.effType) soloMechByStatus.set(mech.statusType, { effType, mech });
}
