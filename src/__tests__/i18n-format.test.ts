import { afterEach, describe, expect, it, vi } from "vitest";

import { i18n } from "../client";
import { createI18nFormat, localeFromProfile } from "../client/i18n-format";

// i18n.format binds Intl to the ACTIVE profile's locale (shipeasy #743): copy in
// Russian must come with Russian dates, numbers and lists — not the browser's.

const d = new Date(Date.UTC(2026, 11, 11, 12, 0, 0));
const utc = { timeZone: "UTC" } as const;

describe("createI18nFormat", () => {
  let locale: string | null = "ru";
  const f = createI18nFormat(() => locale);
  afterEach(() => {
    locale = "ru";
  });

  it("formats dates and times in the active locale", () => {
    expect(f.date(d, { ...utc, dateStyle: "full" })).toBe(
      new Intl.DateTimeFormat("ru", { ...utc, dateStyle: "full" }).format(d),
    );
    expect(f.date(d, { ...utc, dateStyle: "full" })).toContain("декабря");
    expect(f.time(d, utc)).toBe(
      new Intl.DateTimeFormat("ru", {
        ...utc,
        hour: "numeric",
        minute: "2-digit",
      }).format(d),
    );
    // accepts epoch ms and ISO strings too
    expect(f.date(d.getTime(), utc)).toBe(f.date(d.toISOString(), utc));
  });

  it("formats numbers, currency and lists in the active locale", () => {
    expect(f.number(1234567.5)).toBe(new Intl.NumberFormat("ru").format(1234567.5));
    expect(f.currency(10, "EUR")).toBe(
      new Intl.NumberFormat("ru", {
        style: "currency",
        currency: "EUR",
      }).format(10),
    );
    expect(f.list(["портале пациента", "email"])).toBe("портале пациента и email");
    expect(f.list(new Set(["a", "b"]), { type: "disjunction" })).toBe("a или b");
  });

  it("formats relative time from a date or an amount", () => {
    const now = d.getTime();
    expect(f.relative(now - 31 * 24 * 3600 * 1000, { now })).toBe("в прошлом месяце");
    expect(f.relative(now - 3 * 24 * 3600 * 1000, { now })).toBe("3 дня назад");
    expect(f.relative(now + 2 * 3600 * 1000, { now })).toBe("через 2 часа");
    expect(f.relative(now, { now })).toBe("сейчас");
    expect(f.relative(-1, { unit: "day" })).toBe("вчера");
    expect(f.relative(-1, { unit: "day", numeric: "always" })).toBe("1 день назад");
  });

  it("follows a locale change on the next call", () => {
    expect(f.list(["a", "b"])).toBe("a и b");
    locale = "en";
    expect(f.list(["a", "b"])).toBe("a and b");
  });

  it("never throws on bad input", () => {
    expect(f.date("not a date")).toBe("Invalid Date");
    expect(f.relative("not a date")).toBe("Invalid Date");
    locale = "not_a_locale!";
    expect(() => f.number(1)).not.toThrow();
    locale = null;
    expect(f.number(1.5)).toBe(new Intl.NumberFormat().format(1.5));
  });
});

describe("localeFromProfile", () => {
  it.each([
    ["ru:prod", "ru"],
    ["pt-BR:staging", "pt-BR"],
    ["zh-Hant:prod", "zh-Hant"],
    ["marketing", null],
    ["", null],
    [null, null],
  ])("%s → %s", (profile, expected) => {
    expect(localeFromProfile(profile)).toBe(expected);
  });
});

describe("i18n.locale / i18n.format on the facade", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the locale the loader installed", () => {
    vi.stubGlobal("window", {
      i18n: {
        locale: "ru",
        t: (k: string) => k,
        ready: () => {},
        on: () => () => {},
      },
    });
    expect(i18n.locale).toBe("ru");
    expect(i18n.format.list(["a", "b"])).toBe("a и b");
  });

  it("falls back to the bootstrapped profile before the loader is ready", () => {
    vi.stubGlobal("window", { __SE_BOOTSTRAP: { i18nProfile: "ru:prod" } });
    expect(i18n.locale).toBe("ru");
    expect(i18n.format.number(1234.5)).toBe(new Intl.NumberFormat("ru").format(1234.5));
  });
});
