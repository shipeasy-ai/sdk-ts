// The handle `universe(name).assign()` returns. Tiny on purpose: core builds the
// not-enrolled fallback from it without loading the experiments module.

import type { Assignment } from "./types";

export class AssignmentImpl implements Assignment {
  private exposed = false;
  constructor(
    readonly name: string | null,
    readonly group: string | null,
    // Already merged (universeDefaults ⊕ variantOverride) when enrolled;
    // defaults-only (or {}) when not.
    private readonly params: Record<string, unknown>,
    // Fires the single exposure the first time an enrolled param is read.
    // Undefined when not enrolled (nothing to expose). Deduped downstream.
    private readonly onExpose?: () => void,
  ) {}
  get enrolled(): boolean {
    return this.group !== null;
  }
  get<T = unknown>(field: string, fallback?: T, opts?: { exposure?: boolean }): T | undefined {
    // On-read exposure: the first param read of an enrolled assignment logs one
    // exposure, unless the caller opted out with { exposure: false }.
    if (opts?.exposure !== false && !this.exposed && this.onExpose) {
      this.exposed = true;
      this.onExpose();
    }
    const v = this.params[field];
    return v === undefined ? fallback : (v as T);
  }
}
