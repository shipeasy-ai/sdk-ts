import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { i18n } from "../client";

// The i18n loader is a deferred <script>: an SPA's modules run before it, so
// anything rendered then gets the fallbacks. These tests pin the two seams an
// app uses to recover (shipeasy ops #739): onUpdate() must fire on the
// loader's FIRST install (se:i18n:ready), and whenReady({ timeoutMs }) must
// not hang when the profile fetch never lands.

type LoaderI18n = {
  locale: string;
  t: (k: string) => string;
  on: (ev: string, cb: () => void) => () => void;
};

function installLoaderLike(target: EventTarget & { i18n?: LoaderI18n }, strings: Record<string, string>) {
  const subs: Array<() => void> = [];
  target.i18n = {
    locale: "ru",
    t: (k) => strings[k] ?? k,
    on: (ev, cb) => {
      if (ev === "update") subs.push(cb);
      return () => subs.splice(subs.indexOf(cb), 1);
    },
  };
  target.dispatchEvent(new Event("se:i18n:ready"));
  return () => subs.forEach((s) => s());
}

describe("i18n readiness before the deferred loader runs", () => {
  let win: EventTarget & { i18n?: LoaderI18n };
  beforeEach(() => {
    win = new EventTarget() as EventTarget & { i18n?: LoaderI18n };
    vi.stubGlobal("window", win);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("onUpdate registered pre-loader fires on the first install, then on updates", () => {
    const cb = vi.fn();
    i18n.onUpdate(cb);
    expect(i18n.t("nav.home", "Home")).toBe("Home"); // fallback before the loader
    const emitUpdate = installLoaderLike(win, { "nav.home": "Главная" });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(i18n.t("nav.home", "Home")).toBe("Главная");
    emitUpdate();
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it("an unsubscribed pre-loader onUpdate never fires", () => {
    const cb = vi.fn();
    const unsub = i18n.onUpdate(cb);
    unsub();
    const emitUpdate = installLoaderLike(win, {});
    emitUpdate();
    expect(cb).not.toHaveBeenCalled();
  });

  it("whenReady() resolves on se:i18n:ready", async () => {
    const p = i18n.whenReady({ timeoutMs: 10_000 });
    installLoaderLike(win, {});
    await expect(p).resolves.toBeUndefined();
    expect(i18n.ready).toBe(true);
  });

  it("whenReady({ timeoutMs }) resolves when the loader never installs", async () => {
    vi.useFakeTimers();
    let done = false;
    const p = i18n.whenReady({ timeoutMs: 1500 }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(i18n.ready).toBe(false);
  });
});
