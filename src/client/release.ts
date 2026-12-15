// The shared `/sdk/evaluate` result the flags and experiments modules read
// (flags, configs, kill switches, experiment assignments — one round-trip), plus
// the URL / dev-cookie override readers both modules honour. Internal — never an
// entry point of its own; registered automatically by `flagsModule` and
// `experimentsModule`, and absent (no /sdk/evaluate at all) without them.

import { writeOverrideCookie, clearOverrideCookie } from "../devtools-contract/cookie-domain";
import { readParam, type ClientModule, type Engine } from "./core";
import type { EvalResponse, StickyCookieEntry, User } from "./types";

// ---- Sticky bucketing cookie (doc 20 §2) ----
// First-party cookie so SSR server eval and the browser agree on one sticky
// state (same rationale as __se_anon_id). Value is compact JSON
// { "<exp>": { "g": "<group>", "s": "<salt8>" } }; 1y, Lax, Secure on HTTPS,
// NOT HttpOnly (the browser SDK reads it). ~4 KB ceiling ⇒ ≈50-experiment soft
// cap; over-cap we keep what we have (the server simply sees fewer entries).
const STICKY_COOKIE = "__se_sticky";
const STICKY_MAX_BYTES = 3800;

function readStickyCookie(): Record<string, StickyCookieEntry> {
  try {
    const m = ("; " + document.cookie).match(/; __se_sticky=([^;]+)/);
    if (!m) return {};
    const parsed = JSON.parse(decodeURIComponent(m[1]!)) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, StickyCookieEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === "object" && typeof (v as StickyCookieEntry).g === "string") {
        out[k] = { g: (v as StickyCookieEntry).g, s: String((v as StickyCookieEntry).s ?? "") };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStickyCookie(map: Record<string, StickyCookieEntry>): void {
  try {
    let json = JSON.stringify(map);
    // Stay under the byte ceiling: drop entries until it fits (oldest-insertion
    // first via key order). Over-cap the server reads fewer entries — accepted.
    if (json.length > STICKY_MAX_BYTES) {
      const entries = Object.entries(map);
      while (entries.length > 0 && JSON.stringify(Object.fromEntries(entries)).length > STICKY_MAX_BYTES) {
        entries.shift();
      }
      json = JSON.stringify(Object.fromEntries(entries));
    }
    const secure = location.protocol === "https:" ? ";secure" : "";
    document.cookie = `${STICKY_COOKIE}=${encodeURIComponent(json)};path=/;max-age=31536000;samesite=lax${secure}`;
  } catch {}
}

/**
 * Read `?se_exp_<name>=<group>` (and legacy `?se-exp-<name>=…`) URL params
 * and project them into the wire shape `/sdk/evaluate` expects. The worker
 * trusts these and bypasses normal allocation for the named experiments.
 */
function readExperimentOverridesFromUrl(): Record<string, string> {
  if (typeof window === "undefined") return {};
  const out: Record<string, string> = {};
  try {
    const params = new URLSearchParams(window.location.search);
    for (const [k, v] of params) {
      if (!v || v === "default" || v === "none") continue;
      if (k.startsWith("se_exp_")) out[k.slice("se_exp_".length)] = v;
      else if (k.startsWith("se-exp-")) out[k.slice("se-exp-".length)] = v;
    }
  } catch {}
  return out;
}

const TRUE_RX = /^(true|on|1|yes)$/i;
const FALSE_RX = /^(false|off|0|no)$/i;

function parseBool(raw: string): boolean | null {
  if (TRUE_RX.test(raw)) return true;
  if (FALSE_RX.test(raw)) return false;
  return null;
}

function decodeConfigValue(raw: string): unknown {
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

const DEV_OV_COOKIE = "se_ov_dev";

/**
 * Dev-only: mirror the current URL's override params (`se_gate_` / `se_ks_` /
 * `se_config_` / `se_exp_`) into the unsigned `se_ov_dev` session cookie so a
 * server opted in with `devOverrides` sees them too. Params present -> write;
 * none -> delete. The whole body sits behind the literal NODE_ENV guard so
 * bundlers fold it away and production builds ship none of it.
 */
function syncDevOverrideCookie(explicitEnv?: string): void {
  if (typeof process !== "undefined" && process.env.NODE_ENV !== "production") {
    try {
      if (explicitEnv === "prod") return;
      if (typeof document === "undefined" || typeof window === "undefined" || !window.location) {
        return;
      }
      const gates: Record<string, boolean> = {};
      const configs: Record<string, unknown> = {};
      const exps: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(window.location.search)) {
        const g = ["se_ks_", "se_gate_", "se-gate-"].find((p) => k.startsWith(p));
        if (g) {
          const b = parseBool(v);
          if (b !== null) gates[k.slice(g.length)] = b;
          continue;
        }
        const c = ["se_config_", "se-config-"].find((p) => k.startsWith(p));
        if (c) {
          configs[k.slice(c.length)] = decodeConfigValue(v);
          continue;
        }
        const e = ["se_exp_", "se-exp-"].find((p) => k.startsWith(p));
        if (e && v !== "" && v !== "default" && v !== "none") exps[k.slice(e.length)] = v;
      }
      const has =
        Object.keys(gates).length + Object.keys(configs).length + Object.keys(exps).length > 0;
      if (has) {
        const bytes = new TextEncoder().encode(JSON.stringify({ gates, configs, exps }));
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        const val = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        const secure = window.location.protocol === "https:" ? "; secure" : "";
        writeOverrideCookie(DEV_OV_COOKIE, val, `samesite=lax${secure}`);
      } else {
        clearOverrideCookie(DEV_OV_COOKIE);
      }
    } catch {
      /* never let a dev convenience break the app */
    }
  }
}

/**
 * Headers that carry the override cookies to an API the browser will not send
 * them to (e.g. a token-auth API on another origin): `{ "X-Shipeasy-Overrides":
 * "se_ov=…; se_ov_dev=…" }` built from the current `document.cookie`, or `{}`
 * when neither cookie is present. Spread it into your request headers:
 *
 * ```ts
 * fetch(url, { headers: { ...getOverrideHeaders() } });
 * // Apollo: new HttpLink({ uri, headers: { ...getOverrideHeaders() } })
 * ```
 *
 * The API's CORS config must allow the `X-Shipeasy-Overrides` request header.
 */
export function getOverrideHeaders(): Record<string, string> {
  if (typeof document === "undefined") return {};
  try {
    const out: string[] = [];
    for (const name of ["se_ov", "se_ov_dev"]) {
      for (const part of document.cookie.split(";")) {
        const eq = part.indexOf("=");
        if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
        const v = part.slice(eq + 1).trim();
        if (v) {
          out.push(`${name}=${v}`);
          break;
        }
      }
    }
    return out.length ? { "X-Shipeasy-Overrides": out.join("; ") } : {};
  } catch {
    return {};
  }
}

export function readGateOverride(name: string): boolean | null {
  const v =
    readParam(`se_ks_${name}`) ?? readParam(`se_gate_${name}`) ?? readParam(`se-gate-${name}`);
  return v === null ? null : parseBool(v);
}

export function readConfigOverride(name: string): unknown {
  const v = readParam(`se_config_${name}`, `se-config-${name}`);
  if (v === null) return undefined;
  return decodeConfigValue(v);
}

export function readExpOverride(name: string): string | null {
  const v = readParam(`se_exp_${name}`, `se-exp-${name}`);
  if (v === null || v === "" || v === "default" || v === "none") return null;
  return v;
}


/** One engine's evaluate result and the identify() round-trip that refreshes it. */
export class ReleaseState {
  result: EvalResponse | null = null;
  private readonly stickyBucketing: boolean;

  constructor(private readonly engine: Engine) {
    this.stickyBucketing = engine.options.stickyBucketing !== false;
    syncDevOverrideCookie(engine.options.env);
    // Start "ready" with an empty eval result offline so getters read from
    // overrides / code defaults without any /sdk/evaluate having happened.
    if (engine.offline) this.result = { flags: {}, configs: {}, experiments: {}, killswitches: {} };
  }

  async onIdentify(user: User, isCurrent: () => boolean): Promise<void> {
    const e = this.engine;
    const res = await fetch(`${e.baseUrl}/sdk/evaluate?env=${e.env}`, {
      method: "POST",
      headers: { "X-SDK-Key": e.sdkKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        user,
        experiment_overrides: readExperimentOverridesFromUrl(),
        // Private attributes still reach the edge for evaluation (unavoidable —
        // the edge evaluates), but the worker never persists them. See doc 20 §5.
        ...(e.privateAttributes.length > 0 ? { private_attributes: [...e.privateAttributes] } : {}),
        // Sticky state round-trip: send the current cookie map; the worker
        // applies the sticky short-circuit and returns any new assignments.
        ...(this.stickyBucketing ? { sticky: readStickyCookie() } : {}),
      }),
    });
    if (!res.ok) throw new Error(`/sdk/evaluate returned ${res.status}`);
    const data = (await res.json()) as EvalResponse;
    if (!isCurrent()) return;
    this.result = data;
    // Persist any new sticky assignments the worker made back to the cookie so
    // the next request (and SSR server eval) sees the same locked variants.
    if (this.stickyBucketing && data.sticky && Object.keys(data.sticky).length > 0) {
      writeStickyCookie({ ...readStickyCookie(), ...data.sticky });
    }
  }
}

/** Internal module: registered automatically by `flagsModule` and `experimentsModule`. */
export const releaseModule: ClientModule<ReleaseState> = {
  name: "release",
  create: (engine) => new ReleaseState(engine),
};
