// The handle `universe(name).assign()` returns. Tiny on purpose: core builds the
// not-enrolled fallback from it without loading the experiments module.

import type { Assignment } from "./types";

export class AssignmentImpl implements Assignment {
  constructor(
    readonly name: string | null,
    readonly group: string | null,
    private readonly params: Record<string, unknown>,
  ) {}
  get enrolled(): boolean {
    return this.group !== null;
  }
  get<T = unknown>(field: string, fallback?: T): T | undefined {
    const v = this.params[field];
    return v === undefined ? fallback : (v as T);
  }
}

