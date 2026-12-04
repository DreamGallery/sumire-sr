// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

// Small helpers that reproduce Go's zero-value and string semantics for the
// proto-shaped records the simulator reads.

/** Proto/drizzle scalar default: absent and null both mean the proto zero value. */
export function n(value: number | null | undefined): number {
  return value ?? 0;
}

/** Proto/drizzle string default. */
export function s(value: string | null | undefined): string {
  return value ?? '';
}

/**
 * go: snakeName — insert '_' before every uppercase rune except the first and
 * lowercase the rune. Digits and '_' pass through unchanged.
 */
export function snakeName(name: string): string {
  let out = '';
  let index = 0;
  for (const ch of name) {
    if (ch !== ch.toLowerCase() && ch === ch.toUpperCase()) {
      if (index > 0) out += '_';
    }
    out += ch.toLowerCase();
    index++;
  }
  return out;
}
