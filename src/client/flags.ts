// Flags module (browser) — feature flags, kill switches and dynamic configs.
//
//   import { shipeasy, Client } from "@shipeasy/sdk/client/core";
//   import { flagsModule } from "@shipeasy/sdk/client/flags";
//   shipeasy({ clientKey, modules: [flagsModule] });
//   new Client(user).getFlag("new_checkout");

import { requireModule, type ClientModule, type Engine } from "./core";
import { logger } from "../logger";
import { readConfigOverride, readGateOverride, releaseModule, type ReleaseState } from "./release";
import type { FlagDetail, GetConfigOptions } from "./types";

export { getOverrideHeaders, readGateOverride, readConfigOverride } from "./release";

/** One engine's flag, config and kill-switch reads over the evaluate result. */
export class FlagsState {
  // Programmatic overrides (Statsig-style). Precedence (highest first):
  // programmatic override > URL override (?se_gate_/?se_config_) > eval result.
  readonly flagOverrides = new Map<string, boolean>();
  readonly configOverrides = new Map<string, unknown>();
  private readonly release: ReleaseState;

  constructor(private readonly engine: Engine) {
    this.release = engine.module(releaseModule)!;
  }

  clearOverrides(): void {
    this.flagOverrides.clear();
    this.configOverrides.clear();
  }

  /**
   * The value a gate is FORCED to, if anything forces it: a programmatic or
   * devtools override first, then a `?se_gate_` / `?se_ks_` URL override.
   * `undefined` when neither applies. Emits no telemetry.
   */
  forcedFlag(name: string): boolean | undefined {
    const pov = this.flagOverrides.get(name);
    if (pov !== undefined) return pov;
    return readGateOverride(name) ?? undefined;
  }

  /**
   * Evaluate a gate and report WHY (LaunchDarkly variationDetail parity). A
   * local override OR a ?se_gate_/?se_ks_ URL override short-circuits BEFORE
   * telemetry; otherwise exactly one "gate" beacon is emitted. The server
   * pre-evaluates a gate's enabled/killed state into a plain boolean, so OFF
   * folds into DEFAULT here (the browser can't tell "disabled" from "rule
   * denied").
   */
  getFlagDetail(name: string): FlagDetail {
    const forced = this.forcedFlag(name);
    if (forced !== undefined) return { value: forced, reason: "OVERRIDE" };
    this.engine.telemetry.emit("gate", name);
    const result = this.release.result;
    if (result === null) return { value: false, reason: "CLIENT_NOT_READY" };
    // A partial payload (bootstrap or a malformed wire response) can lack the
    // `flags` map entirely — treat that like the gate being absent.
    const flags = result.flags;
    if (!flags || !(name in flags)) return { value: false, reason: "FLAG_NOT_FOUND" };
    const value = flags[name] ?? false;
    return { value, reason: value ? "RULE_MATCH" : "DEFAULT" };
  }

  /**
   * Read a feature gate. Returns `defaultValue` ONLY when the gate cannot be
   * evaluated (not ready or flag not found) — never for a gate that legitimately
   * evaluates to false.
   */
  getFlag(name: string, defaultValue = false): boolean {
    const d = this.getFlagDetail(name);
    if (d.reason === "CLIENT_NOT_READY" || d.reason === "FLAG_NOT_FOUND") return defaultValue;
    return d.value;
  }

  getConfig<T = unknown>(name: string, decodeOrOpts?: ((raw: unknown) => T) | GetConfigOptions<T>): T | undefined {
    this.engine.telemetry.emit("config", name);
    const opts: GetConfigOptions<T> =
      typeof decodeOrOpts === "function" ? { decode: decodeOrOpts } : (decodeOrOpts ?? {});
    const fallback = ("defaultValue" in opts ? opts.defaultValue : undefined) as T | undefined;
    const hasProgrammatic = this.configOverrides.has(name);
    const result = this.release.result;
    if (!hasProgrammatic && result === null) return fallback;
    const urlOv = hasProgrammatic ? undefined : readConfigOverride(name);
    const raw = hasProgrammatic
      ? this.configOverrides.get(name)
      : urlOv !== undefined
        ? urlOv
        : result?.configs?.[name];
    if (raw === undefined) return fallback;
    if (!opts.decode) return raw as T;
    try {
      return opts.decode(raw);
    } catch (err) {
      logger.warn(`[shipeasy] getConfig('${name}') decode failed:`, String(err));
      return undefined;
    }
  }

  getKillswitch(name: string, switchKey?: string): boolean {
    this.engine.telemetry.emit("ks", name);
    const result = this.release.result;
    if (result === null) return false;
    const ks = result.killswitches?.[name];
    if (ks === undefined) return false;
    if (typeof ks === "boolean") return switchKey === undefined ? ks : false;
    if (switchKey === undefined) return false;
    return ks[switchKey] === true;
  }
}

/** The flags module (flags + kill switches + configs). Pass it to `shipeasy({ modules: [...] })`. */
export const flagsModule: ClientModule<FlagsState> = {
  name: "flags",
  requires: [releaseModule],
  create: (engine) => new FlagsState(engine),
};

/** Force `getFlag(name)` to return `value`, ignoring URL overrides + eval. */
export function overrideFlag(name: string, value: boolean): void {
  requireModule(flagsModule, "overrideFlag").flagOverrides.set(name, value);
}

/** Force `getConfig(name)` to return `value`, ignoring URL overrides + eval. */
export function overrideConfig(name: string, value: unknown): void {
  requireModule(flagsModule, "overrideConfig").configOverrides.set(name, value);
}
