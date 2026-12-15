// Rules data shared by the flags and experiments modules: the `/sdk/flags`
// blob (gates, configs, kill switches), the canonical gate evaluator, URL and
// signed-cookie overrides. Internal — never an entry point of its own. The
// experiments module depends on it for targeting / holdout gates, which is why
// it is separate from the flags module's public API.

import { AsyncLocalStorage } from "node:async_hooks";

import { OVERRIDE_COOKIE_NAME, extractOverrideCookie, verifyOverrideCookie, type OverrideMap } from "../overrides/cookie";
import { getShipeasyServerClient, type Engine, type ServerModule } from "./core";
import { murmur3 } from "./murmur";
import type { FlagsBlob, Gate, GateRule, StackedGateEntry, User } from "./types";

export function isEnabled(v: 0 | 1 | boolean | undefined): boolean {
  return v === 1 || v === true;
}

function toNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

export function matchRule(rule: GateRule, user: User): boolean {
  const actual = user[rule.attr];
  switch (rule.op) {
    case "eq":
      return actual === rule.value;
    case "neq":
      return actual !== rule.value;
    case "in":
      return Array.isArray(rule.value) && (rule.value as unknown[]).includes(actual as unknown);
    case "not_in":
      return Array.isArray(rule.value) && !(rule.value as unknown[]).includes(actual as unknown);
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const a = toNum(actual);
      const b = toNum(rule.value);
      if (a === null || b === null) return false;
      if (rule.op === "gt") return a > b;
      if (rule.op === "gte") return a >= b;
      if (rule.op === "lt") return a < b;
      return a <= b;
    }
    case "contains":
      if (typeof actual === "string" && typeof rule.value === "string")
        return actual.includes(rule.value);
      if (Array.isArray(actual)) return (actual as unknown[]).includes(rule.value);
      return false;
    case "regex":
      if (typeof actual !== "string" || typeof rule.value !== "string") return false;
      try {
        return new RegExp(rule.value).test(actual);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/**
 * Resolve the bucketing unit. With `bucketBy` set (e.g. company_id), hash on
 * that attribute so a whole org buckets together; else fall back to
 * user_id ?? anonymous_id. Mirrors the canonical `pickIdentifier` in
 * @shipeasy/core (doc 20 §4) — keep in sync across every SDK.
 */
export function pickIdentifier(user: User, bucketBy?: string | null): string | undefined {
  if (bucketBy) {
    const v = user[bucketBy];
    if (typeof v === "string" && v.length > 0) return v;
    if (typeof v === "number") return String(v);
  }
  return user.user_id ?? user.anonymous_id;
}

function clampPct(n: number): number {
  if (n < 0) return 0;
  if (n > 10000) return 10000;
  return n;
}

// Effective rollout % for a stack entry at time `now`. A condition with no
// explicit rolloutPct defaults to 100% (match ⇒ pass); a rollout to 0%. A ramp
// overrides the static % via truncating-toward-zero integer division — the
// cross-SDK contract (experiment-platform/04-evaluation.md).
function effectivePct(entry: StackedGateEntry, now: number): number {
  const base = entry.type === "condition" ? (entry.rolloutPct ?? 10000) : (entry.rolloutPct ?? 0);
  const ramp = entry.ramp;
  if (!ramp) return base;
  if (now <= ramp.startAt) return ramp.from;
  if (now >= ramp.startAt + ramp.durationMs) return ramp.to;
  const delta = ramp.to - ramp.from; // signed
  const elapsed = now - ramp.startAt;
  return clampPct(ramp.from + Math.trunc((delta * elapsed) / ramp.durationMs));
}

// Hash the caller into [0,10000) and test against `pct`. No-unit contract
// (experiment-platform/18): a fully-rolled bucket is on for everyone without a
// unit id; a fractional one needs a stable unit, so it is off.
function bucketHit(pct: number, uid: string | undefined, salt: string): boolean {
  if (pct <= 0) return false;
  if (!uid) return pct >= 10000;
  if (pct >= 10000) return true;
  return murmur3(`${salt}:${uid}`) % 10000 < pct;
}

function evalStackEntry(
  entry: StackedGateEntry,
  user: User,
  fallbackSalt: string,
  now: number,
): boolean {
  if (entry.type === "condition") {
    const rules = entry.rules ?? [];
    if (rules.length === 0) return false;
    const mode = entry.pass ?? "all";
    const matched =
      mode === "any" ? rules.some((r) => matchRule(r, user)) : rules.every((r) => matchRule(r, user));
    if (!matched) return false;
    // Rules matched — bucket at the per-condition rollout. A distinct default
    // salt (the entry id) keeps each step's bucket independent yet stable.
    const salt = entry.salt && entry.salt.length > 0 ? entry.salt : entry.id || fallbackSalt;
    return bucketHit(effectivePct(entry, now), pickIdentifier(user, entry.bucketBy), salt);
  }
  // rollout — salt fallback is the gate salt so existing entries don't re-bucket.
  const salt = entry.salt && entry.salt.length > 0 ? entry.salt : fallbackSalt;
  return bucketHit(effectivePct(entry, now), pickIdentifier(user, entry.bucketBy), salt);
}

export function evalGateInternal(gate: Gate, user: User): boolean {
  if (isEnabled(gate.killswitch)) return false;
  if (!isEnabled(gate.enabled)) return false;
  // Modern gatekeepers ship an ordered `stack`; evaluate it top-to-bottom and
  // pass on the first entry whose rules match AND whose bucket hits. This is the
  // canonical model — the flat `rules`/`rolloutPct` below are a lossy
  // approximation (a whitelist condition at 100% collapses to `rolloutPct: 0`
  // once the public rollout is 0%, which the flat path would wrongly read as
  // "never"). Mirrors @shipeasy/core evalGatekeeper — keep the two in sync.
  const stack = gate.stack;
  if (Array.isArray(stack) && stack.length > 0) {
    const now = Date.now();
    for (const entry of stack) {
      if (evalStackEntry(entry, user, gate.salt, now)) return true;
    }
    return false;
  }
  for (const rule of gate.rules ?? []) {
    if (!matchRule(rule, user)) return false;
  }
  const uid = user.user_id ?? user.anonymous_id;
  // No unit id (e.g. an unidentified SSR request before any anon id is minted):
  // a fully-rolled gate is on for everyone, so it can be answered without
  // bucketing. A fractional rollout genuinely needs a stable unit to bucket —
  // deny rather than guess. See experiment-platform/18-identity-bucketing.md.
  if (!uid) return gate.rolloutPct >= 10000;
  return murmur3(`${gate.salt}:${uid}`) % 10000 < gate.rolloutPct;
}

// ---- Universe assignment (mutual-exclusion pool eval) ----

const TRUE_RX = /^(true|on|1|yes)$/i;
const FALSE_RX = /^(false|off|0|no)$/i;

function parseOverrideBool(raw: string): boolean | null {
  if (TRUE_RX.test(raw)) return true;
  if (FALSE_RX.test(raw)) return false;
  return null;
}

function decodeOverrideConfigValue(raw: string): unknown {
  if (raw.startsWith("b64:")) {
    try {
      const json = atob(raw.slice(4).replace(/-/g, "+").replace(/_/g, "/"));
      return JSON.parse(json);
    } catch {
      return raw;
    }
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function parseOverrides(rawUrl: string): {
  gates: Record<string, boolean>;
  configs: Record<string, unknown>;
  experiments: Record<string, string>;
} {
  const gates: Record<string, boolean> = {};
  const configs: Record<string, unknown> = {};
  const experiments: Record<string, string> = {};
  try {
    const url = new URL(rawUrl, "http://localhost");
    for (const [k, v] of url.searchParams) {
      // `se_gate_` / `se-gate-` are the browser SDK's aliases for `se_ks_`
      // (readGateOverride); without them a link that forces a gate client-side
      // rendered the server's real value into the bootstrap instead.
      const gatePrefix = ["se_ks_", "se_gate_", "se-gate-"].find((p) => k.startsWith(p));
      if (gatePrefix) {
        const b = parseOverrideBool(v);
        if (b !== null) gates[k.slice(gatePrefix.length)] = b;
      } else if (k.startsWith("se_cf_")) {
        configs[k.slice(6)] = decodeOverrideConfigValue(v);
      } else if (k.startsWith("se_config_")) {
        configs[k.slice(10)] = decodeOverrideConfigValue(v);
      } else if (k.startsWith("se_exp_")) {
        const name = k.slice(7);
        if (v && v !== "default" && v !== "none") experiments[name] = v;
      }
    }
  } catch {}
  return { gates, configs, experiments };
}

// ---- Engine ----

/**
 * Upper bound on one `/sdk/flags` or `/sdk/experiments` request, body included.
 *
 * `shipeasy()` awaits the first fetch, so an app that awaits `shipeasy()` before
 * rendering (an SSR root loader) cannot render until it settles. Unbounded, one
 * stalled subrequest held a page for 20s (shipeasy ops #726). On a timeout the
 * fetch rejects like any network error: reads serve the last blob or code
 * defaults, and the next `initOnce()` / poll tries again. Same budget as the
 * SSR i18n fetch.
 */
const BLOB_FETCH_TIMEOUT_MS = 2000;

export async function fetchBlob<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs = BLOB_FETCH_TIMEOUT_MS,
): Promise<{ res: Response; body: T | undefined }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await globalThis.fetch(url, { headers, signal: controller.signal });
    const body = res.ok && res.status !== 304 ? ((await res.json()) as T) : undefined;
    return { res, body };
  } finally {
    clearTimeout(timer);
  }
}

// ---- Request-scoped signed override map (DevTools `se_ov` cookie) ----
//
// `shipeasy()` / `withRequestOverrides()` verify the cookie once and run the
// rest of the request inside this scope; `Client` reads consult it (programmatic
// override > cookie > normal evaluation). Parked on a registry-shared Symbol so
// every bundle layer shares one instance, and entered with `run()` — never
// `enterWith`, which workerd lacks. Outside a scope nothing changes.
const _REQ_OVERRIDES_ALS_SYM = Symbol.for("@shipeasy/sdk:request-overrides-als");
type GlobalWithReqOv = Record<symbol, unknown> & {
  [_REQ_OVERRIDES_ALS_SYM]?: AsyncLocalStorage<OverrideMap>;
};
const _requestOverridesALS: AsyncLocalStorage<OverrideMap> =
  ((globalThis as GlobalWithReqOv)[_REQ_OVERRIDES_ALS_SYM] as
    | AsyncLocalStorage<OverrideMap>
    | undefined) ??
  ((globalThis as GlobalWithReqOv)[_REQ_OVERRIDES_ALS_SYM] = new AsyncLocalStorage<OverrideMap>());

export function hasOwn(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

export function currentRequestOverrides(): OverrideMap | undefined {
  try {
    return _requestOverridesALS.getStore();
  } catch {
    return undefined;
  }
}

export function requestOverride(kind: "gates" | "configs", name: string): unknown {
  const m = currentRequestOverrides()?.[kind];
  return m && hasOwn(m, name) ? (m as Record<string, unknown>)[name] : undefined;
}

/** Name of the request header that carries the override cookies (cookie syntax). */
export const OVERRIDES_HEADER_NAME = "X-Shipeasy-Overrides";

/** First non-empty `name=value` found in the given cookie-syntax strings, in order. */
function pickOverrideCookie(
  name: string,
  ...inputs: (string | null | undefined)[]
): string | null {
  for (const input of inputs) {
    if (!input) continue;
    for (const part of input.split(";")) {
      const eq = part.indexOf("=");
      if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
      const v = part.slice(eq + 1).trim();
      if (v) {
        try {
          return decodeURIComponent(v);
        } catch {
          return v;
        }
      }
    }
  }
  return null;
}

/** Cookie carrying the unsigned dev-only URL overrides (browser writer, non-prod). */
export const DEV_OVERRIDE_COOKIE_NAME = "se_ov_dev";

/**
 * Decode a `se_ov_dev` value (bare, or inside a full `Cookie:` header, possibly
 * URL-encoded): base64url(JSON `{gates,configs,exps}`), no signature. Malformed
 * input yields null and never throws.
 */
export function decodeDevOverrideCookie(input: string | null | undefined): OverrideMap | null {
  if (!input) return null;
  try {
    let value: string | null = input;
    if (input.includes("=") || input.includes(";")) {
      value = null;
      for (const part of input.split(";")) {
        const eq = part.indexOf("=");
        if (eq >= 0 && part.slice(0, eq).trim() === DEV_OVERRIDE_COOKIE_NAME) {
          value = part.slice(eq + 1).trim();
          break;
        }
      }
    }
    if (!value) return null;
    value = decodeURIComponent(value);
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const json = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    const o = JSON.parse(json) as Partial<OverrideMap> | null;
    if (!o || typeof o !== "object" || Array.isArray(o)) return null;
    const obj = (v: unknown): Record<string, never> =>
      v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, never>) : {};
    return { gates: obj(o.gates), configs: obj(o.configs), exps: obj(o.exps) };
  } catch {
    return null;
  }
}

/**
 * Verify the request's signed DevTools override cookie (`se_ov`) once, then run
 * `fn` with the verified overrides applied to every server `Client` read inside
 * it (`getFlag` / `getFlagDetail` / `getKillswitch` / `getConfig` /
 * `universe().assign()`). Accepts the raw `Cookie:` header or a bare cookie
 * value. Fail-closed: with no project override key from Shipeasy, a missing,
 * forged or expired cookie, `fn` simply runs against real values.
 *
 * ```ts
 * app.use((req, res, next) => withRequestOverrides(req.headers.cookie, next));
 * ```
 */
export async function withRequestOverrides<T>(
  cookieHeader: string | null | undefined,
  fn: () => T | Promise<T>,
  overridesHeader?: string | null,
): Promise<T> {
  let verified: OverrideMap | null = null;
  try {
    const engine = getShipeasyServerClient();
    // Per cookie name the `Cookie` header wins; `X-Shipeasy-Overrides` (same
    // cookie syntax, for APIs the browser can't send cookies to) fills in.
    const signedValue =
      pickOverrideCookie(OVERRIDE_COOKIE_NAME, cookieHeader, overridesHeader) ??
      (cookieHeader && !/[=;]/.test(cookieHeader) ? cookieHeader : null);
    verified = (await engine?.verifyOverrides(signedValue)) ?? null;
    // Unsigned dev-only cookie: looked at ONLY when opted in and non-production.
    // Merged UNDER the signed map (signed wins per name).
    if (engine?.devOverridesActive) {
      const devValue = pickOverrideCookie(DEV_OVERRIDE_COOKIE_NAME, cookieHeader, overridesHeader);
      const dev = decodeDevOverrideCookie(
        devValue ?? (cookieHeader && !/[=;]/.test(cookieHeader) ? cookieHeader : null),
      );
      if (dev) {
        verified = {
          gates: { ...dev.gates, ...(verified?.gates ?? {}) },
          configs: { ...dev.configs, ...(verified?.configs ?? {}) },
          exps: { ...dev.exps, ...(verified?.exps ?? {}) },
        };
      }
    }
  } catch {
    verified = null;
  }
  return verified ? _requestOverridesALS.run(verified, fn) : fn();
}

const EMPTY_FLAGS: FlagsBlob = { version: "test", plan: "free", gates: {}, configs: {}, killswitches: {} };

/** The live `/sdk/flags` blob for one engine, plus its fetch and verify logic. */
export class RulesState {
  blob: FlagsBlob | null = null;
  private etag: string | null = null;

  constructor(private readonly engine: Engine) {
    const initial = engine.options.initialBlob;
    // Seed an empty blob when offline so getters read from overrides / code
    // defaults without any fetch having happened.
    if (initial || engine.offline) this.blob = initial ?? { ...EMPTY_FLAGS };
  }

  async refresh(): Promise<boolean> {
    const headers: Record<string, string> = { "X-SDK-Key": this.engine.apiKey };
    if (this.etag) headers["If-None-Match"] = this.etag;
    const env = this.engine.explicitEnv;
    const envQuery = env ? `?env=${encodeURIComponent(env)}` : "";
    const { res, body } = await fetchBlob<FlagsBlob>(
      `${this.engine.baseUrl}/sdk/flags${envQuery}`,
      headers,
    );
    this.engine.notePollInterval(Number(res.headers.get("X-Poll-Interval") ?? "30") || 30);
    if (res.status === 304) return false;
    if (!res.ok) throw new Error(`/sdk/flags returned ${res.status}`);
    const etag = res.headers.get("ETag");
    if (etag) this.etag = etag;
    this.blob = body as FlagsBlob;
    return true;
  }

  /** Evaluate the named gate for `user` against the loaded blob (false when absent). */
  evalGate(name: string, user: User): boolean {
    const gate = this.blob?.gates[name];
    return gate ? evalGateInternal(gate, user) : false;
  }

  /**
   * Verify a signed DevTools override cookie (`se_ov`) against this project's
   * VERIFY key from the flags blob, returning the override map or null. Fails
   * closed (null) when the key is absent, the cookie is missing/forged/expired,
   * or on any error.
   */
  async verifyOverrides(cookieInput: string | null | undefined): Promise<OverrideMap | null> {
    const encodedKp = this.blob?.overrideKey;
    const keyId = this.blob?.overrideKeyId;
    if (!encodedKp || !keyId) return null;
    const value = extractOverrideCookie(cookieInput);
    if (!value) return null;
    try {
      const res = await verifyOverrideCookie(value, encodedKp, { keyId });
      return res.ok ? res.payload.ov : null;
    } catch {
      return null;
    }
  }
}

/** Internal module: registered automatically by `flagsModule` and `experimentsModule`. */
export const rulesModule: ServerModule<RulesState> = {
  name: "rules",
  create: (engine) => new RulesState(engine),
};
