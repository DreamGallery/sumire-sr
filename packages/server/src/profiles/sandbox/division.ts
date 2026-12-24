import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { readStructuredRows } from '../../db/masterTables.ts';
import { isSandbox } from '../../profile.ts';

// The client checks membership before it requests a ranking. Use the first
// division in the installed master, whose IDs need not match other releases.
function firstDivisionId(): string | undefined {
  if (!isSandbox()) return;
  try {
    const id = readStructuredRows('Division').find(row => row.Order === 1)?.Id;
    if (typeof id === 'string' && id.trim()) return id;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('sandbox: could not read the Division master, leaving membership unchanged');
    }
  }
}

export const SANDBOX_DIVISION_ID = firstDivisionId();

/** Accounts that have not logged in since the update belong on the same boards. */
export function rankingDivisionId(user: Decoded): string | undefined {
  return SANDBOX_DIVISION_ID ? user.DivisionId || SANDBOX_DIVISION_ID : user.DivisionId;
}
