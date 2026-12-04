// Registry of master override sources.
//
// A module that owns a feature (the race plugin today) registers itself here at
// import time. `spec.ts` runs every registered source on each build, so a
// feature never writes client blobs or touches the Postgres master itself.
import type { MasterOverrideSource } from './types.ts';

const sources = new Map<string, MasterOverrideSource>();

/** Register a source; a second registration under the same name replaces it in place. */
export function registerMasterOverrideSource(source: MasterOverrideSource): void {
  sources.set(source.name, source);
}

/** Registered sources in registration order (stable within a process). */
export function listMasterOverrideSources(): MasterOverrideSource[] {
  return [...sources.values()];
}

/** Test hook: forget every registered source so each test starts from a known set. */
export function resetMasterOverrideSourcesForTests(): void {
  sources.clear();
}
