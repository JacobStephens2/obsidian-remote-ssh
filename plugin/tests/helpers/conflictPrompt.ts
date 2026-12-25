import type { ConflictPrompt } from '../../src/conflict/ConflictResolver';

/** A promise-only prompt, for tests that don't need to drive a click. */
export function answering<const T>(answer: T | Promise<T>): ConflictPrompt<T> {
  return { prompt: async () => answer, close() {} };
}
