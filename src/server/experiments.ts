// Experiments module — universes, `assign()`, exposures, sticky bucketing.
//
//   import { experimentsModule, universe } from "@shipeasy/sdk/server/experiments";
//   configure({ apiKey, modules: [experimentsModule] });
//   universe("checkout").assign(user).get("cta_label");
//
// Targeting and holdout gates are evaluated against the rules blob, so this
// module pulls in the shared rules data (never the flags module's public API).

import { AssignmentImpl } from "./assignment";
import { getShipeasyServerClient, warnMissingModule, type Engine, type ServerModule } from "./core";
import { murmur3 } from "./murmur";
import { currentRequestOverrides, hasOwn, parseOverrides, pickIdentifier, rulesModule, type RulesState } from "./rules";
import { safeRun } from "../logger";
import type { OverrideMap } from "../overrides/cookie";
import type {
  Assignment,
  BootstrapPayload,
  Experiment,
  ExperimentGroup,
  ExpsBlob,
  StickyBucketStore,
  StickyContext,
  StickyEntry,
  UniverseParamSchema,
  User,
} from "./types";

/** A process-local sticky store (Map-backed). Handy for tests + single-process servers. */
export function createInMemoryStickyStore(
  seed?: Record<string, Record<string, StickyEntry>>,
): StickyBucketStore {
  const m = new Map<string, Record<string, StickyEntry>>(Object.entries(seed ?? {}));
  return {
    get: (unit) => m.get(unit),
    set: (unit, exp, entry) => {
      const cur = m.get(unit) ?? {};
      cur[exp] = entry;
      m.set(unit, cur);
    },
  };
}

/** Flatten a universe param schema to a plain `name → default` map — the
 *  defaults `assign()` layers under a variant's override map (§B2). Returns null
 *  for a null/empty schema so the merge short-circuits. Mirrors @shipeasy/core. */
function paramDefaultsFromSchema(
  schema: UniverseParamSchema | null | undefined,
): Record<string, unknown> | null {
  if (!schema || schema.length === 0) return null;
  const out: Record<string, unknown> = {};
  for (const p of schema) out[p.name] = p.default;
  return out;
}

/** `universeDefaults ⊕ variantOverride` — a variant inherits every universe
 *  default it doesn't explicitly override (§B2). */
function mergeParams(
  paramDefaults: Record<string, unknown> | null,
  groupParams: Record<string, unknown>,
): Record<string, unknown> {
  return paramDefaults ? { ...paramDefaults, ...groupParams } : { ...groupParams };
}

/** A unit's standing in one experiment: an assigned `group` (with merged params),
 *  `holdout` (universe carve-out or holdout gate — never assigned), or `out`. */
interface ExpStanding {
  state: "group" | "holdout" | "out";
  group?: string;
  params?: Record<string, unknown>;
}

/**
 * Targeting → universe holdout → holdout gate → sticky → allocation (pooled or
 * legacy) → weighted group split. The single local mirror of @shipeasy/core's
 * `classifyExperiment` — keep the two in sync (see experiment-platform/04). The
 * caller supplies `evalGate` (a gate-name → boolean lookup over the flags blob)
 * so the two gate checks reuse the SDK's real gate evaluation.
 */
/** Resolve a forced override group for `uid` (spec step 1): ID overrides (tier 1)
 *  beat cohort/GK overrides (tier 2); within cohort overrides the first (pre-sorted
 *  by priority) gate that passes wins. Returns the forced group name or null. The
 *  caller applies eligibility + group-existence (forced-but-gated). Mirrors
 *  @shipeasy/core `resolveForcedGroup`, but evaluates cohort gates via `evalGate`. */
function resolveForcedGroupLocal(
  exp: Experiment,
  uid: string,
  evalGate: (name: string) => boolean,
): string | null {
  const byId = exp.idOverrides?.[uid];
  if (byId) return byId;
  if (exp.cohortOverrides) {
    for (const co of exp.cohortOverrides) {
      if (evalGate(co.gate)) return co.group;
    }
  }
  return null;
}

function classifyExperimentLocal(
  exp: Experiment,
  user: User,
  holdoutRange: [number, number] | null,
  paramDefaults: Record<string, unknown> | null,
  evalGate: (name: string) => boolean,
  sticky?: StickyContext,
): ExpStanding {
  const asGroup = (g: ExperimentGroup): ExpStanding => ({
    state: "group",
    group: g.name,
    params: mergeParams(paramDefaults, g.params),
  });

  if (exp.targetingGate && !evalGate(exp.targetingGate)) return { state: "out" };

  const uid = pickIdentifier(user, exp.bucketBy);
  if (!uid) return { state: "out" };

  // One segment in the universe's shared `[0, 10000)` hash space. The holdout
  // carve-out AND every experiment's pool slice are disjoint ranges of THIS
  // segment — that's what makes "held out / taken / free" a real partition.
  const universeSeg = murmur3(`${exp.universe}:${uid}`) % 10000;

  if (holdoutRange) {
    const [lo, hi] = holdoutRange;
    if (universeSeg >= lo && universeSeg <= hi) return { state: "holdout" };
  }

  if (exp.holdoutGate && evalGate(exp.holdoutGate)) return { state: "holdout" };

  const salt8 = exp.salt.slice(0, 8);

  // Durable overrides (spec step 1, forced-but-gated). Reached only once the unit
  // has passed targeting and is not held out, so an override may now pin the group
  // — bypassing allocation + the weighted pick but NOT the gates above. ID
  // overrides (tier 1) beat cohort/GK overrides (tier 2); a forced group that no
  // longer exists falls through to normal allocation. No-op when unconfigured, so
  // v1/v2 stay byte-identical. Mirrors @shipeasy/core `classifyExperiment`.
  const forced = resolveForcedGroupLocal(exp, uid, evalGate);
  if (forced) {
    const g = exp.groups.find((x) => x.name === forced);
    if (g) {
      sticky?.set({ g: g.name, s: salt8 });
      return asGroup(g);
    }
  }

  if (sticky) {
    const entry = sticky.get();
    if (entry && entry.s === salt8) {
      const g = exp.groups.find((x) => x.name === entry.g);
      if (g) return asGroup(g);
    }
  }

  // Allocation. Pooled (hashVersion ≥ 2 with a slice) gives real mutual
  // exclusion: the unit's universe segment must fall in the claimed range. Legacy
  // falls back to an independent per-experiment salt so siblings overlap freely.
  const pooled =
    (exp.hashVersion ?? 1) >= 2 &&
    exp.poolOffsetBp != null &&
    exp.poolSizeBp != null &&
    exp.poolSizeBp > 0;
  if (pooled) {
    const lo = exp.poolOffsetBp as number;
    const hi = lo + (exp.poolSizeBp as number);
    if (universeSeg < lo || universeSeg >= hi) return { state: "out" };
  } else {
    if (murmur3(`${exp.salt}:alloc:${uid}`) % 10000 >= exp.allocationPct) return { state: "out" };
  }

  // Group split over `[0, usable)` where `usable = 10000 − reserved`; a unit in
  // the reserved tail is left unassigned so an appended variant can absorb it (§B5).
  const reserved = Math.max(0, Math.min(10000, exp.reservedHeadroomBp ?? 0));
  const usable = 10000 - reserved;
  const groupHash = murmur3(`${exp.salt}:group:${uid}`) % 10000;
  if (groupHash >= usable) return { state: "out" };
  let cumulative = 0;
  for (let i = 0; i < exp.groups.length; i++) {
    const g = exp.groups[i];
    cumulative += g.weight;
    if (groupHash < cumulative || i === exp.groups.length - 1) {
      sticky?.set({ g: g.name, s: salt8 });
      return asGroup(g);
    }
  }
  return { state: "out" };
}

/** One engine's experiments: the `/sdk/experiments` blob and every read over it. */
export class ExperimentsState {
  blob: ExpsBlob | null = null;
  private etag: string | null = null;
  // Programmatic overrides — win over allocation, holdouts and targeting.
  readonly overrides = new Map<string, { group: string; params: Record<string, unknown> }>();
  // Bounded per-process exposure dedup (`uid:exp:group`) so auto-exposure from
  // repeated assign() calls doesn't spam /collect. Cleared past a soft cap.
  private readonly exposureSeen = new Set<string>();
  private readonly rules: RulesState;

  constructor(private readonly engine: Engine) {
    this.rules = engine.module(rulesModule)!;
    if (engine.options.initialBlob || engine.offline) {
      this.blob = { version: "test", universes: {}, experiments: {} };
    }
  }

  async refresh(): Promise<boolean> {
    const headers: Record<string, string> = { "X-SDK-Key": this.engine.apiKey };
    if (this.etag) headers["If-None-Match"] = this.etag;
    const res = await globalThis.fetch(`${this.engine.baseUrl}/sdk/experiments`, { headers });
    if (res.status === 304) return false;
    if (!res.ok) throw new Error(`/sdk/experiments returned ${res.status}`);
    const etag = res.headers.get("ETag");
    if (etag) this.etag = etag;
    this.blob = (await res.json()) as ExpsBlob;
    return true;
  }

  clearOverrides(): void {
    this.overrides.clear();
  }

  /**
   * Bind the per-experiment sticky seam over the configured {@link StickyBucketStore}
   * for one (unit, experiment). Absent store ⇒ deterministic (no sticky).
   */
  private bindSticky(name: string, uid: string): StickyContext | undefined {
    const store = this.engine.options.stickyStore;
    if (!store) return undefined;
    return {
      get: () => store.get(uid)?.[name],
      set: (entry) => store.set(uid, name, entry),
    };
  }

  /**
   * Evaluate one experiment by name for `user` — override → full classify
   * pipeline (targeting → universe holdout → holdout gate → sticky → allocation
   * → group), merging the universe defaults under the assigned variant (§B2).
   */
  private evalExperiment(name: string, exp: Experiment, user: User): ExpStanding {
    const paramDefaults = paramDefaultsFromSchema(this.blob?.universes[exp.universe]?.param_schema);
    const ov = this.overrides.get(name);
    if (ov) return { state: "group", group: ov.group, params: mergeParams(paramDefaults, ov.params) };
    if (!this.rules.blob || !this.blob) return { state: "out" };
    if (exp.status !== "running") return { state: "out" };

    const holdoutRange = this.blob.universes[exp.universe]?.holdout_range ?? null;
    const evalGate = (gname: string): boolean => this.rules.evalGate(gname, user);
    const uid = pickIdentifier(user, exp.bucketBy);
    const sticky = uid ? this.bindSticky(name, uid) : undefined;
    return classifyExperimentLocal(exp, user, holdoutRange, paramDefaults, evalGate, sticky);
  }

  /**
   * Assign `user` within `universeName`. A universe is a mutual-exclusion pool,
   * so a unit lands in **at most one** experiment; the returned {@link Assignment}
   * exposes the variant + resolved params and auto-logs a single exposure when
   * enrolled. An un-enrolled unit still resolves `get()` to the universe defaults.
   * Never throws.
   */
  assignUniverse(universeName: string, user: User): Assignment {
    this.engine.telemetry.emit("experiment", universeName);
    const paramDefaults = paramDefaultsFromSchema(this.blob?.universes[universeName]?.param_schema);
    const notEnrolled = (): Assignment => new AssignmentImpl(null, null, paramDefaults ?? {});
    if (!this.blob) return notEnrolled();

    // Candidate running experiments in this universe. Deterministic order:
    // pool-slice offset asc (slices are disjoint so ≤1 matches under pooling),
    // then name. A universe-held-out or unallocated unit falls through to the
    // defaults-only handle.
    const candidates = Object.entries(this.blob.experiments)
      .filter(([, e]) => e.universe === universeName && e.status === "running")
      .sort(
        (a, b) => (a[1].poolOffsetBp ?? 0) - (b[1].poolOffsetBp ?? 0) || a[0].localeCompare(b[0]),
      );

    const reqExps = currentRequestOverrides()?.exps;
    for (const [name, exp] of candidates) {
      // Programmatic override > signed cookie override > normal evaluation.
      if (reqExps && !this.overrides.has(name) && hasOwn(reqExps, name)) {
        const group = reqExps[name];
        if (typeof group === "string") {
          const params = exp.groups.find((g) => g.name === group)?.params ?? {};
          return new AssignmentImpl(
            name,
            group,
            mergeParams(paramDefaults, params as Record<string, unknown>),
            () => this.postExposure(user, name, group),
          );
        }
      }
      const c = this.evalExperiment(name, exp, user);
      if (c.state === "group") {
        const group = c.group as string;
        // On-read exposure (spec step 7): defer the single exposure to the first
        // param read via the callback, instead of firing it here at assign time.
        return new AssignmentImpl(name, group, c.params ?? {}, () =>
          this.postExposure(user, name, group),
        );
      }
      // "holdout"/"out": try the next candidate — under pooling only one slice
      // can match, so the loop naturally lands on the winner (or falls through).
    }
    return notEnrolled();
  }

  /**
   * POST a single exposure for an enrolled `(user, experiment, group)`. Deduped
   * per process (bounded set) so repeated `assign()` calls in one server don't
   * spam `/collect`. Fire-and-forget; no-op when the network is disabled.
   */
  private postExposure(user: User, experiment: string, group: string): void {
    if (this.engine.offline) return;
    const uid = user.user_id ?? user.anonymous_id;
    const dedupKey = `${uid ?? ""}:${experiment}:${group}`;
    if (this.exposureSeen.has(dedupKey)) return;
    if (this.exposureSeen.size > 5000) this.exposureSeen.clear();
    this.exposureSeen.add(dedupKey);
    this.engine.sendEvents(
      [
        {
          type: "exposure",
          experiment,
          group,
          ...(user.user_id !== undefined ? { user_id: user.user_id } : {}),
          ...(user.anonymous_id !== undefined ? { anonymous_id: user.anonymous_id } : {}),
          ts: Date.now(),
        },
      ],
      "exposure send",
    );
  }

  /** The experiments half of the SSR bootstrap (`evaluate()`). */
  contribute(out: BootstrapPayload, user: User, rawUrl?: string, verified?: OverrideMap | null): void {
    // Per-universe param defaults so the client can resolve `universe(name).get()`
    // to a default even when the unit is not enrolled anywhere in the universe.
    const universes = (out.universes ??= {});
    for (const [name, exp] of Object.entries(this.blob?.experiments ?? {})) {
      this.engine.telemetry.emit("experiment", exp.universe);
      const uniName = exp.universe;
      if (!(uniName in universes)) {
        universes[uniName] = {
          defaults: paramDefaultsFromSchema(this.blob?.universes[uniName]?.param_schema) ?? {},
        };
      }
      const c = this.evalExperiment(name, exp, user);
      out.experiments[name] =
        c.state === "group"
          ? { inExperiment: true, group: c.group as string, params: c.params ?? {}, universe: uniName }
          : { inExperiment: false, group: "control", params: {}, universe: uniName };
    }
    const forced: Record<string, string> = {
      ...(rawUrl ? parseOverrides(rawUrl).experiments : {}),
      ...(verified?.exps ?? {}),
    };
    for (const [name, group] of Object.entries(forced)) {
      const uni = this.blob?.experiments[name]?.universe;
      out.experiments[name] = { inExperiment: true, group, params: {}, ...(uni ? { universe: uni } : {}) };
    }
  }
}

/**
 * The experiments module. Pass it to `configure({ modules: [...] })`.
 * Registers the shared rules data too (targeting and holdout gates need it).
 */
export const experimentsModule: ServerModule<ExperimentsState> = {
  name: "experiments",
  requires: [rulesModule],
  create: (engine) => new ExperimentsState(engine),
};

const notEnrolled = <P>(): Assignment<P> => new AssignmentImpl(null, null, {}) as Assignment<P>;

/**
 * `universe(name).assign(user)` — assign `user` within a universe (a
 * mutual-exclusion pool: at most one experiment). Auto-logs one exposure on the
 * first param read. Returns the universe defaults when not enrolled; never throws.
 */
export function universe<P = Record<string, unknown>>(
  name: string,
): { assign(user: User): Assignment<P> } {
  return {
    assign: (user: User): Assignment<P> =>
      safeRun<Assignment<P>>("universe.assign", notEnrolled<P>(), () => {
        const state = getShipeasyServerClient()?.module(experimentsModule);
        if (!state) {
          warnMissingModule("experiments", "universe().assign");
          return notEnrolled<P>();
        }
        return state.assignUniverse(name, user) as Assignment<P>;
      }),
  };
}

/**
 * Force `universe(...).assign()` to put every unit in `group` of experiment
 * `name` with `params`, ignoring allocation, holdouts, and targeting.
 */
export function overrideExperiment(name: string, group: string, params: Record<string, unknown>): void {
  const state = getShipeasyServerClient()?.module(experimentsModule);
  if (!state) {
    throw new Error(
      "[shipeasy] overrideExperiment(...) needs the experiments module — configure({ modules: [experimentsModule, ...] }).",
    );
  }
  state.overrides.set(name, { group, params });
}

// Request-scoped DevTools overrides (signed `se_ov` cookie) — shared with the
// other release module, exported from both entries.
export {
  withRequestOverrides,
  decodeDevOverrideCookie,
  OVERRIDES_HEADER_NAME,
  DEV_OVERRIDE_COOKIE_NAME,
} from "./rules";
