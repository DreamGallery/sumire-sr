import '@sumire-sr/protocol/gen/registry.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { decodeMessage, encodeMessage, msgRegistry, Reader, Writer, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { client, db } from '../db/client.ts';
import { accounts, players } from '../db/schema.ts';
import { getCondition, getItem } from '../master/index.ts';
import { deleteTestPlayers, isDatabaseUnreachable } from '../testing/deleteTestPlayers.ts';
import { getHandler, type RpcContext } from './handlers.ts';
import { getItemAmount, grantItem } from './inventory.ts';
import { getCorpusResponses, loadCorpus } from './replay/corpus.ts';
import './catalogs.ts';

after(async () => { await client.end({ timeout: 5 }); });

test('exchange spends inventory and applies the monthly limit under the player lock', async t => {
  if (!process.env.SUMIRE_DATA_DIR) return t.skip('requires exchange catalog');
  loadCorpus();
  if (!getCorpusResponses('Exchange:List').length) return t.skip('requires Exchange:List capture');
  const currency = 'item-medal-friend';
  const reward = 'item-card_limit_break';
  const boothId = 'exchange-friend-medal-23-0926';
  const exchangeId = boothId + '-item-1';
  try {
    if (!await getCondition('cd-' + boothId) || !await getItem(reward)) return t.skip('requires seeded master tables');
  } catch (err) {
    if (isDatabaseUnreachable(err)) return t.skip('requires PostgreSQL');
    throw err;
  }

  const accountId = 'test-exchange-' + randomUUID();
  const id = 'test-exchange-player-' + randomUUID();
  const call = async (method: string, request: Decoded = {}) => {
    const name = 'Exchange:' + method;
    const responseShape = 'Solis.Common.Proto.Api.Exchange' + method + 'Response';
    const out = await getHandler(name)({
      name, request, responseShape, auth: { ok: true, claims: { sub: accountId } },
    } as RpcContext);
    const shape = msgRegistry.get(responseShape)!;
    const writer = new Writer();
    encodeMessage(shape, out, writer);
    return decodeMessage(shape, new Reader(writer.toBytes()));
  };
  const execute = (Count: number) => call('Execute', { ExchangeId: exchangeId, Count });
  const left = async () => {
    const booth = (await call('List')).Booths.find((b: Decoded) => b.Id === boothId);
    return booth.Exchanges.find((i: Decoded) => i.Id === exchangeId).LeftCount ?? 0;
  };
  const reset = Date.parse('2026-12-31T15:00:00Z');
  let now = reset - 1;
  t.mock.method(Date, 'now', () => now);
  try {
    await db.insert(accounts).values({ id: accountId, displayName: 'Exchange test' });
    await db.insert(players).values({ id, accountId, name: 'Exchange test' });
    await assert.rejects(execute(0), /invalid request/);
    await assert.rejects(execute(-1), /invalid request/);
    await assert.rejects(call('Execute', { ExchangeId: 'missing', Count: 1 }), /unavailable item/);
    await assert.rejects(execute(1), /insufficient balance/);
    assert.equal(await left(), 10);
    await grantItem(id, currency, 275);
    await assert.rejects(execute(11), /purchase limit/);
    const first = await execute(9);
    assert.equal(first.Results[0].AmountI64, 90);
    assert.equal(first.AfterExchangeItem.LeftCount, 1);
    assert.equal(first.Booth.Exchanges.find((i: Decoded) => i.Id === exchangeId).LeftCount, 1);
    assert.equal(first.CommonResponse.UpdatedData.Items.find((i: Decoded) => i.ItemId === currency).Amount, 50);
    const attempts = await Promise.allSettled([execute(1), execute(1)]);
    assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
    assert.equal(await getItemAmount(id, currency), 25);
    assert.equal(await getItemAmount(id, reward), 100);
    assert.equal(await left(), 0);
    now = reset;
    assert.equal(await left(), 10);
    const next = await execute(1);
    assert.equal(next.CommonResponse.DeletedData.Items[0].ItemId, currency);
    assert.equal(await getItemAmount(id, currency), 0);
    assert.equal(await getItemAmount(id, reward), 110);
    assert.equal(await left(), 9);
  } finally {
    await deleteTestPlayers([id], [accountId]);
  }
});
