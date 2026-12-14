import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { i18n } from "../client";
import { formatMessage } from "../client/i18n-message";

// i18n message formatting: the ICU subset ({name}, number, date, plural,
// selectordinal, select) every Shipeasy renderer implements identically.

type Vector = {
  name: string;
  locale: string;
  message: string;
  vars: Record<string, string | number | null>;
  expected: string;
};

// Vendored byte-for-byte from the shipeasy monorepo's
// packages/core/src/i18n/__fixtures__/message-vectors.json (drift-checked there).
const vectors: { cases: Vector[] } = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "i18n-message-vectors.json"), "utf8"),
);

describe("formatMessage — cross-renderer golden vectors", () => {
  for (const c of vectors.cases) {
    it(c.name, () => {
      expect(formatMessage(c.message, c.vars, c.locale)).toBe(c.expected);
    });
  }
});

const SSR_SYM = Symbol.for("@shipeasy/sdk:ssr-i18n");
type G = Record<symbol, unknown>;

describe("i18n.t renders messages", () => {
  afterEach(() => {
    delete (globalThis as G)[SSR_SYM];
    vi.unstubAllGlobals();
  });

  it("formats an ICU value from the SSR store in the request's locale", () => {
    (globalThis as G)[SSR_SYM] = () => ({
      locale: "de",
      strings: {
        due: "{who, select, team {Fällig} other {Deine Aufgabe ist fällig}} am {d, date}",
      },
    });
    expect(i18n.t("due", "x", { who: "me", d: new Date("2026-03-05T12:00:00Z") })).toBe(
      "Deine Aufgabe ist fällig am 5.3.2026",
    );
  });

  it("formats a fallback when the key is missing", () => {
    expect(
      i18n.t("rank", "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}", { n: 23 }),
    ).toBe("23rd");
  });

  it("still formats on top of an older loader that only substitutes {{name}}", () => {
    vi.stubGlobal("window", {
      i18n: {
        locale: "en",
        t: (k: string, vars?: Record<string, unknown>) =>
          k === "files"
            ? `{{who}}: {n, plural, one {# file} other {# files}}`.replace(
                "{{who}}",
                String(vars?.who),
              )
            : k,
        on: () => () => {},
        ready: () => {},
      },
    });
    expect(i18n.t("files", "x", { who: "Ann", n: 1200 })).toBe("Ann: 1,200 files");
  });

  it("trusts a loader that formats messages itself (window.i18n.icu) — one call, no re-parse", () => {
    const t = vi.fn((k: string, vars?: Record<string, unknown>) =>
      k === "greet" ? `Hi ${String(vars?.name)}` : k,
    );
    vi.stubGlobal("window", {
      i18n: { locale: "en", icu: 1, t, on: () => () => {}, ready: () => {} },
    });
    // A value containing braces must come back exactly as the loader rendered it.
    expect(i18n.t("greet", "x", { name: "{n, number}", n: 5 })).toBe("Hi {n, number}");
    expect(t).toHaveBeenCalledTimes(1);
    expect(i18n.t("missing", "Fallback {n, number}", { n: 5000 })).toBe("Fallback 5,000");
  });
});
