// Flags module — feature flags, kill switches and dynamic configs.
//
//   import { configure, Client } from "@shipeasy/sdk/server/core";
//   import { flagsModule } from "@shipeasy/sdk/server/flags";
//   configure({ apiKey, modules: [flagsModule] });
//   new Client(user).getFlag("new_checkout");

import { requireModule, type Engine, type ServerModule } from "./core";
import { logger } from "../logger";
import type { OverrideMap } from "../overrides/cookie";
import {
  evalGateInternal,
  isEnabled,
  parseOverrides,
  requestOverride,
  rulesModule,
  type RulesState,
} from "./rules";
import type { BootstrapPayload, FlagDetail, GetConfigOptions, User } from "./types";

/** One engine's flag, config and kill-switch reads over the rules blob. */
export class FlagsState {
  // Programmatic overrides (Statsig-style); they win over the fetched blob.
  readonly flagOverrides = new Map<string, boolean>();
  readonly configOverrides = new Map<string, unknown>();
  private readonly rules: RulesState;

  constructor(private readonly engine: Engine) {
    this.rules = engine.module(rulesModule)!;
  }

  clearOverrides(): void {
    this.flagOverrides.clear();
    this.configOverrides.clear();
  }

  /**
   * Evaluate a gate and report WHY (LaunchDarkly variationDetail parity). A
   * local override short-circuits BEFORE telemetry; otherwise exactly one
   * "gate" beacon is emitted.
   */
  getFlagDetail(name: string, user: User): FlagDetail {
    // 1. Local override wins and skips telemetry (mirrors the override path).
    const ov = this.flagOverrides.get(name);
    if (ov !== undefined) return { value: ov, reason: "OVERRIDE" };
    // 1b. Signed DevTools cookie override for the current request scope.
    const cov = requestOverride("gates", name);
    if (typeof cov === "boolean") return { value: cov, reason: "OVERRIDE" };
    // Single telemetry emit for every non-override path (steps 2–5).
    this.engine.telemetry.emit("gate", name);
    const blob = this.rules.blob;
    // 2. No rules blob loaded yet.
    if (!blob) return { value: false, reason: "CLIENT_NOT_READY" };
    // 3. Gate absent from the loaded blob.
    const gate = blob.gates[name];
    if (!gate) return { value: false, reason: "FLAG_NOT_FOUND" };
    // 4. Gate present but disabled / killed — read the same fields the canonical
    //    eval reads so the two never drift.
    if (isEnabled(gate.killswitch) || !isEnabled(gate.enabled)) {
      return { value: false, reason: "OFF" };
    }
    // 5. Real evaluation.
    const value = evalGateInternal(gate, user);
    return { value, reason: value ? "RULE_MATCH" : "DEFAULT" };
  }

  /**
   * Read a feature gate. Returns `defaultValue` ONLY when the gate cannot be
   * evaluated (client not initialized or flag not found) — never for a gate that
   * legitimately evaluates to false.
   */
  getFlag(name: string, user: User, defaultValue = false): boolean {
    const d = this.getFlagDetail(name, user);
    if (d.reason === "CLIENT_NOT_READY" || d.reason === "FLAG_NOT_FOUND") return defaultValue;
    return d.value;
  }

  getConfig<T = unknown>(name: string, decodeOrOpts?: ((raw: unknown) => T) | GetConfigOptions<T>): T | undefined {
    this.engine.telemetry.emit("config", name);
    const opts: GetConfigOptions<T> =
      typeof decodeOrOpts === "function" ? { decode: decodeOrOpts } : (decodeOrOpts ?? {});
    let has = this.configOverrides.has(name);
    let raw = has ? this.configOverrides.get(name) : this.rules.blob?.configs[name]?.value;
    if (!has) {
      // Signed DevTools cookie override (request scope) — below programmatic.
      const cov = requestOverride("configs", name);
      if (cov !== undefined) {
        has = true;
        raw = cov;
      }
    }
    // Config key absent (not overridden, not in the blob): return the supplied
    // default if any, else undefined — backward compatible.
    if (raw === undefined && !has) {
      return ("defaultValue" in opts ? opts.defaultValue : undefined) as T;
    }
    if (!opts.decode) return raw as T;
    // A user-supplied decode callback is the one place a plain getConfig can
    // throw — never let it into the caller; log and fall back to the default.
    try {
      return opts.decode(raw);
    } catch (err) {
      logger.warn(`[shipeasy] getConfig('${name}') decode failed:`, String(err));
      return ("defaultValue" in opts ? opts.defaultValue : undefined) as T;
    }
  }

  getKillswitch(name: string, switchKey?: string): boolean {
    this.engine.telemetry.emit("ks", name);
    // Signed DevTools cookie override: `gates` shares one namespace with kill
    // switches, but only the whole-switch read honours it (sub-keys untouched).
    if (switchKey === undefined) {
      const cov = requestOverride("gates", name);
      if (typeof cov === "boolean") return cov;
    }
    const ks = this.rules.blob?.killswitches?.[name];
    if (!ks) return false;
    if (switchKey === undefined) return isEnabled(ks.killed);
    // Named-switch semantics (cross-SDK contract): a configured switch key wins;
    // an UNCONFIGURED key falls back to the kill switch's top-level `killed`
    // value (so `getKillswitch(name, variable)` is safe before any per-key
    // override is published).
    const switches = ks.switches ?? {};
    if (Object.prototype.hasOwnProperty.call(switches, switchKey)) {
      return isEnabled(switches[switchKey]);
    }
    return isEnabled(ks.killed);
  }

  /** The flags / configs / kill-switches half of the SSR bootstrap (`evaluate()`). */
  contribute(out: BootstrapPayload, user: User, rawUrl?: string, verified?: OverrideMap | null): void {
    const blob = this.rules.blob;
    for (const [name, gate] of Object.entries(blob?.gates ?? {})) {
      this.engine.telemetry.emit("gate", name);
      out.flags[name] = evalGateInternal(gate, user);
    }
    for (const [name, entry] of Object.entries(blob?.configs ?? {})) {
      this.engine.telemetry.emit("config", name);
      out.configs[name] = entry.value;
    }
    for (const [name, ks] of Object.entries(blob?.killswitches ?? {})) {
      this.engine.telemetry.emit("ks", name);
      if (ks.switches && Object.keys(ks.switches).length > 0) {
        const sw: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(ks.switches)) sw[k] = isEnabled(v);
        out.killswitches[name] = sw;
      } else {
        out.killswitches[name] = isEnabled(ks.killed);
      }
    }
    if (rawUrl) {
      const ov = parseOverrides(rawUrl);
      Object.assign(out.flags, ov.gates);
      Object.assign(out.configs, ov.configs);
    }
    // Verified signed-cookie overrides, applied AFTER URL overrides so a
    // same-request cookie wins. `gates` covers feature flags AND kill switches
    // (shared namespace): apply to `flags`, and mirror onto `killswitches` for
    // any name that is a known kill switch.
    if (verified) {
      Object.assign(out.flags, verified.gates);
      for (const [name, val] of Object.entries(verified.gates)) {
        if (blob?.killswitches && name in blob.killswitches) out.killswitches[name] = val;
      }
      Object.assign(out.configs, verified.configs);
    }
  }
}

/** The flags module (flags + kill switches + configs). Pass it to `configure({ modules: [...] })`. */
export const flagsModule: ServerModule<FlagsState> = {
  name: "flags",
  requires: [rulesModule],
  create: (engine) => new FlagsState(engine),
};

/** Force `getFlag(name, …)` to return `value`, ignoring the fetched gate. */
export function overrideFlag(name: string, value: boolean): void {
  requireModule(flagsModule, "overrideFlag").flagOverrides.set(name, value);
}

/** Force `getConfig(name)` to return `value`, ignoring the fetched config. */
export function overrideConfig(name: string, value: unknown): void {
  requireModule(flagsModule, "overrideConfig").configOverrides.set(name, value);
}

// Request-scoped DevTools overrides (signed `se_ov` cookie) — shared with the
// other release module, exported from both entries.
export {
  withRequestOverrides,
  decodeDevOverrideCookie,
  OVERRIDES_HEADER_NAME,
  DEV_OVERRIDE_COOKIE_NAME,
} from "./rules";
