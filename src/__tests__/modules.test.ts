// The modular contract (sdk-design skill, "every SDK is modular"):
//   - configure({ modules }) runs ONLY the listed modules — no network call for
//     a module the app did not ask for;
//   - a read/track/see whose module is missing logs ONE warning and returns the
//     safe default — it never throws into product code;
//   - a test helper (overrideFlag, …) whose module is missing throws, because a
//     silently-ignored override hides a broken test.
// The full barrels register every module, so the default behaviour is unchanged.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Client, configure, configureForTesting, overrideFlag, _resetShipeasyServerForTests, _resetConfigureForTests } from "../server/index";
import { Engine as ServerEngine, _resetMissingModuleWarningsForTests } from "../server/core";
import { flagsModule } from "../server/flags";
import { errorsModule } from "../server/errors";
import { eventsModule } from "../server/events";
import { experimentsModule } from "../server/experiments";
import { Engine as ClientEngine, _resetMissingModuleWarningsForTests as _resetClientWarnings } from "../client/core";
import { errorsModule as clientErrorsModule } from "../client/errors";
import { flagsModule as clientFlagsModule } from "../client/flags";
import { eventsModule as clientEventsModule } from "../client/events";

const okJson = (body: unknown) =>
  Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve(body) });

function stubFetch() {
  const fetchMock = vi.fn((url: string) => {
    if (url.includes("/sdk/flags"))
      return okJson({ version: "v", plan: "free", gates: {}, configs: {}, killswitches: {} });
    if (url.includes("/sdk/experiments")) return okJson({ version: "v", universes: {}, experiments: {} });
    if (url.includes("/sdk/evaluate")) return okJson({ flags: {}, configs: {}, experiments: {}, killswitches: {} });
    return okJson({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const urls = (m: ReturnType<typeof stubFetch>) => m.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  _resetShipeasyServerForTests();
  _resetConfigureForTests();
  _resetMissingModuleWarningsForTests();
  _resetClientWarnings();
});
afterEach(() => {
  _resetShipeasyServerForTests();
  _resetConfigureForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("server: modules", () => {
  it("errors-only fetches neither the flags nor the experiments blob", async () => {
    const fetchMock = stubFetch();
    const engine = configure({ apiKey: "sk", modules: [errorsModule], isNetworkEnabled: true });
    await engine.initOnce();
    expect(urls(fetchMock).filter((u) => u.includes("/sdk/"))).toEqual([]);
  });

  it("flags-only fetches /sdk/flags but not /sdk/experiments", async () => {
    const fetchMock = stubFetch();
    const engine = configure({ apiKey: "sk", modules: [flagsModule], isNetworkEnabled: true });
    await engine.initOnce();
    expect(urls(fetchMock).some((u) => u.includes("/sdk/flags"))).toBe(true);
    expect(urls(fetchMock).some((u) => u.includes("/sdk/experiments"))).toBe(false);
  });

  it("experiments pulls in the shared rules state, so gates still resolve", async () => {
    const fetchMock = stubFetch();
    const engine = configure({ apiKey: "sk", modules: [experimentsModule], isNetworkEnabled: true });
    await engine.initOnce();
    expect(urls(fetchMock).some((u) => u.includes("/sdk/flags"))).toBe(true);
    expect(urls(fetchMock).some((u) => u.includes("/sdk/experiments"))).toBe(true);
  });

  it("a read without its module warns once and returns the default", () => {
    configureForTesting({ modules: [eventsModule] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const c = new Client({ user_id: "u_1" });
    expect(c.getFlag("anything")).toBe(false);
    expect(c.getFlag("anything", true)).toBe(true);
    expect(c.getConfig("cfg")).toBeUndefined();
    const flagWarnings = warn.mock.calls.flat().join("\n").match(/getFlag\(\) needs the flags module/g);
    expect(flagWarnings).toHaveLength(1);
    expect(warn.mock.calls.flat().join("\n")).toContain("@shipeasy/sdk/server/flags");
  });

  it("track without the events module is a silent no-op default, not a throw", () => {
    configureForTesting({ modules: [flagsModule] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => new Client({ user_id: "u_1" }).track("purchase", { value: 1 })).not.toThrow();
  });

  it("a test helper without its module throws", () => {
    configureForTesting({ modules: [eventsModule] });
    expect(() => overrideFlag("x", true)).toThrow(/needs the flags module/);
  });

  it("an Engine with no modules list gets every module from the barrel", () => {
    const engine = new ServerEngine({ apiKey: "", testMode: true });
    for (const name of ["flags", "experiments", "events", "errors", "i18n"] as const)
      expect(engine.hasModule(name)).toBe(true);
  });
});

describe("client: modules", () => {
  it("errors-only never calls /sdk/evaluate on identify", async () => {
    const fetchMock = stubFetch();
    const engine = new ClientEngine({ sdkKey: "ck", isNetworkEnabled: true, modules: [clientErrorsModule] });
    await engine.identify({ user_id: "u_1" });
    expect(urls(fetchMock).some((u) => u.includes("/sdk/evaluate"))).toBe(false);
    engine.destroy();
  });

  it("flags calls /sdk/evaluate on identify", async () => {
    const fetchMock = stubFetch();
    const engine = new ClientEngine({ sdkKey: "ck", isNetworkEnabled: true, modules: [clientFlagsModule] });
    await engine.identify({ user_id: "u_1" });
    expect(urls(fetchMock).some((u) => u.includes("/sdk/evaluate"))).toBe(true);
    engine.destroy();
  });

  it("a read without its module warns once and returns the default", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const engine = new ClientEngine({ sdkKey: "ck", isNetworkEnabled: false, modules: [clientEventsModule] });
    expect(engine.getFlag("x")).toBe(false);
    expect(engine.getFlag("x", true)).toBe(true);
    const hits = warn.mock.calls.flat().join("\n").match(/needs the flags module/g);
    expect(hits).toHaveLength(1);
    engine.destroy();
  });
});

describe("core entry without a modules list", () => {
  it("warns that nothing is configured; an explicit empty list stays quiet", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const saved = ServerEngine.defaultModules;
    ServerEngine.defaultModules = []; // what @shipeasy/sdk/server/core alone leaves
    try {
      new ServerEngine({ apiKey: "", testMode: true, modules: [] });
      expect(warn).not.toHaveBeenCalled();
      new ServerEngine({ apiKey: "", testMode: true });
      expect(warn.mock.calls.flat().join("\n")).toContain("no modules configured");
    } finally {
      ServerEngine.defaultModules = saved;
    }
  });
});
