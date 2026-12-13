// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

import '@sumire-sr/protocol/gen/registry.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { convertFanEventFans, fixedFanEventRewards } from './fanEventFinish.ts';

function channels(tickets: number): Decoded[] {
  return [
    { ResourceType: 1, ResourceId: 'item-card_enhance' },
    { ResourceType: 1, ResourceId: 'item-card_skill' },
    { ResourceType: 1, ResourceId: 'item-gacha_ticket_piece-area-02', Amount: tickets },
    { ResourceType: 1, ResourceId: 'item-quest_contest_ticket', Amount: 1 },
  ];
}

test('fan event rewards match the two Solis veteran profiles', () => {
  const handshake = fixedFanEventRewards(
    { Id: 'act-fan-01', Level: 40 }, 6, 10000, channels(113), [true, true, true, false],
  );
  assert.deepEqual(handshake.grants.map(g => g.amount), [267567, 1843736, 1872, 213, 1]);
  assert.equal(handshake.characterExp, 283140);
  assert.deepEqual(handshake.conversion, { lightPpm: 234, middlePpm: 234 });

  const signing = fixedFanEventRewards(
    { Id: 'act-fan-03', Level: 35 }, 4, 10000, channels(113), [true, true, true, true],
  );
  assert.deepEqual(signing.grants.map(g => g.amount), [254299, 940364, 1743, 162, 1]);
  assert.equal(signing.characterExp, 269100);
  assert.deepEqual(signing.conversion, { lightPpm: 182, middlePpm: 182 });
});

test('level 31 photo sessions use A rewards once and convert each original fan tier separately', () => {
  const event = { Id: 'act-fan-02', Level: 31, Type: 3 };
  const rewards = (level: number, rank: number, coefficient = 10000) =>
    fixedFanEventRewards({ ...event, Level: level }, rank, coefficient, channels(102), [true, true, true, true]);
  const result = rewards(31, 4);
  const amounts = [205395, 1643121, 995, 148, 1];
  assert.deepEqual(result.grants.map(g => g.amount), amounts);
  assert.deepEqual(rewards(31, 4, 20000).grants.map(g => g.amount), amounts.map(n => n * 2));
  assert.equal(result.characterExp, 263925);
  assert.equal(rewards(31, 5).characterExp, undefined);
  assert.equal(rewards(32, 4).characterExp, undefined);
  assert.equal(rewards(32, 4).grants[3].amount, 146);
  const character: Decoded = { LightFanAmount: 250000, MiddleFanAmount: 100000, HeavyFanAmount: 500 };
  convertFanEventFans(character, result.conversion, {
    LiveLightFanAmountWeightPermil: 50, LiveMiddleFanAmountWeightPermil: 200, LiveHeavyFanAmountWeightPermil: 500,
  });
  assert.deepEqual(character, {
    LightFanAmount: 249814, MiddleFanAmount: 99967, HeavyFanAmount: 719, AudienceCandidateAmount: 32842,
  });
});

test('fan event boost multiplies all channels, rank applies only where a variant exists', () => {
  const event = { Id: 'act-fan-01', Level: 1, Type: 1 };
  const rewards = fixedFanEventRewards(event, 6, 20000, channels(21), [true, true, true, false]);
  assert.equal(rewards.grants[0].amount, 2 * Math.floor(267567 * 21 / 113));
  assert.equal(rewards.grants[3].amount, 79);
  assert.equal(rewards.grants[4].amount, 2);
  assert.equal(rewards.characterExp, undefined);
  assert.throws(() => fixedFanEventRewards(event, 6, 0, channels(21), []), /invalid reward/);
});

test('fan conversion uses original tiers, preserves total fans and rounds audience terms separately', () => {
  const character: Decoded = { LightFanAmount: 250000, MiddleFanAmount: 249998, HeavyFanAmount: 5 };
  const setting = {
    LiveLightFanAmountWeightPermil: 50, LiveMiddleFanAmountWeightPermil: 200, LiveHeavyFanAmountWeightPermil: 500,
  };
  convertFanEventFans(character, { lightPpm: 234, middlePpm: 234 }, setting);
  assert.deepEqual(character, {
    LightFanAmount: 249941, MiddleFanAmount: 249999, HeavyFanAmount: 63, AudienceCandidateAmount: 62527,
  });
});
