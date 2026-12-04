// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

// Master status names and destination efficacies used by formation preparation
// and the legacy skill compiler.
import { SkillEfficacyType, StatusEffectType } from './enums.ts';
import type { SkillEfficacy } from './types.ts';
import { snakeName } from './util.ts';

/**
 * statusNames maps the snake_cased master status label to its enum value,
 * built from the generated enum names exactly like compile.go does.
 */
const table = new Map<string, number>();
for (const [name, value] of Object.entries(StatusEffectType)) {
  table.set(snakeName(name), value);
}
// Old target IDs use this generic label for A-skill score up.
table.set('skill_score_up', StatusEffectType.ActiveSkillScoreUp);
table.set('vocal', StatusEffectType.VocalUp);

export const statusNames: ReadonlyMap<string, number> = table;

/** Wire value -> generated member name (penum.StatusEffectType_name lookup). */
const nameByValue = new Map<number, string>();
for (const [name, value] of Object.entries(StatusEffectType)) {
  if (!nameByValue.has(value)) nameByValue.set(value, name);
}

export function statusName(value: number): string | undefined {
  return nameByValue.get(value);
}

/** go: statusID — reject unknown labels and the Unknown member. */
export function statusID(id: string): number {
  const value = statusNames.get(id.trim());
  if (value === undefined || value === StatusEffectType.Unknown) {
    throw new Error(`unknown status name: ${id}`);
  }
  return value;
}

/** go: statusEfficacy — the efficacy whose generated name matches the status. */
export function statusEfficacy(status: number): number {
  const name = statusName(status);
  if (name === undefined) return SkillEfficacyType.Unknown;
  const value = (SkillEfficacyType as Record<string, number>)[name];
  return value ?? SkillEfficacyType.Unknown;
}

/** Identifies the exact definition that must be implemented. */
export class UnsupportedError extends Error {
  readonly definition: string;
  readonly reason: string;

  constructor(definition: string, reason: string) {
    super(`unsupported live definition ${JSON.stringify(definition)}: ${reason}`);
    this.name = 'UnsupportedError';
    this.definition = definition;
    this.reason = reason;
  }
}

export function unsupported(id: string, reason: string): UnsupportedError {
  return new UnsupportedError(id, reason);
}

/**
 * Lets adapters resolve destination status caps without duplicating the encoded
 * master-ID parser or loading all efficacies.
 */
export function conversionStatusEfficacyType(row: SkillEfficacy): {
  typ: number;
  matched: boolean;
  error?: UnsupportedError;
} {
  if (row === null || (row.Type ?? 0) !== SkillEfficacyType.StatusEffectChange) {
    return { typ: SkillEfficacyType.Unknown, matched: false };
  }
  const targetID = row.SkillTargetId ?? '';
  const id = row.Id ?? '';
  const prefix = 'ef-status_effect_change-' + targetID + '-';
  if (targetID === '' || !id.startsWith(prefix)) {
    return { typ: SkillEfficacyType.Unknown, matched: true, error: unsupported(id, 'status change shape') };
  }
  const parts = id.slice(prefix.length).split('-');
  if (parts.length !== 2) {
    return { typ: SkillEfficacyType.Unknown, matched: true, error: unsupported(id, 'status change shape') };
  }
  let status: number;
  try {
    status = statusID(parts[1]);
  } catch {
    return { typ: SkillEfficacyType.Unknown, matched: true, error: unsupported(id, 'unknown status name') };
  }
  const typ = statusEfficacy(status);
  if (typ === SkillEfficacyType.Unknown) {
    return { typ, matched: true, error: unsupported(id, 'unknown destination efficacy') };
  }
  return { typ, matched: true };
}
