import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';

// The three standard daily passes last 180 days. Special passes belong to
// individual events and have a different lifetime.
const dailyTickets = new Set([
  'item-daily_quest_ticket_01', 'item-daily_quest_ticket_02', 'item-daily_quest_ticket_03',
]);
const DAY_MS = 86_400_000;
const JST = 9 * 60 * 60 * 1000;

export function isDailyTicket(id: string): boolean {
  return dailyTickets.has(id);
}

// End of the JST calendar day 180 days after receipt.
export function dailyTicketExpiry(now: number): number {
  return (Math.floor((now + JST) / DAY_MS) + 180 + 1) * DAY_MS - JST - 1;
}

// Keep the original key for permanent inventory, including old undated passes.
export function itemKey(item: Decoded): string {
  const id = String(item.ItemId ?? '');
  return isDailyTicket(id) && Number(item.ExpiredTime) > 0 ? id + '\u0001' + item.ExpiredTime : id;
}

// Match User:Get's order without rearranging unrelated inventory.
export function orderedItems(items: Decoded[], now: number): Decoded[] {
  const active = availableItems(items, now);
  const tickets = active.filter(item => isDailyTicket(item.ItemId));
  if (tickets.length < 2) return active;
  tickets.sort((a, b) => a.ItemId.localeCompare(b.ItemId) || (a.ExpiredTime || Infinity) - (b.ExpiredTime || Infinity));
  let i = 0;
  return active.map(item => isDailyTicket(item.ItemId) ? tickets[i++] : item);
}

export function availableItems(items: Decoded[], now: number): Decoded[] {
  return items.filter(item => !isDailyTicket(item.ItemId) ||
    (item.Amount > 0 && (!item.ExpiredTime || item.ExpiredTime > now)));
}
