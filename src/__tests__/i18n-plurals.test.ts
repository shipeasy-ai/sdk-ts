import { afterEach, describe, expect, it } from "vitest";

import { i18n } from "../client";

// Plural selection in i18n.t(): suffix keys (`key.one` / `.few` / `.many` /
// `.other`) picked by Intl.PluralRules for the active locale, plus ICU
// `{count, plural, …}` blocks in values and fallbacks. Strings come from the
// SSR store the server SDK parks on a shared Symbol (no window in this suite).

const SSR_SYM = Symbol.for("@shipeasy/sdk:ssr-i18n");
type G = Record<symbol, unknown>;

function withStrings(locale: string, strings: Record<string, string>) {
  (globalThis as G)[SSR_SYM] = () => ({ locale, strings });
}

afterEach(() => {
  delete (globalThis as G)[SSR_SYM];
});

describe("i18n.t plurals — suffix keys", () => {
  const ru = {
    "q.count.one": "{{count}} вопрос",
    "q.count.few": "{{count}} вопроса",
    "q.count.many": "{{count}} вопросов",
    "q.count.other": "{{count}} вопроса",
  };

  it("picks the Russian one/few/many form by count", () => {
    withStrings("ru", ru);
    expect(i18n.t("q.count", "{{count}} questions", { count: 1 })).toBe("1 вопрос");
    expect(i18n.t("q.count", "{{count}} questions", { count: 2 })).toBe("2 вопроса");
    expect(i18n.t("q.count", "{{count}} questions", { count: 5 })).toBe("5 вопросов");
    expect(i18n.t("q.count", "{{count}} questions", { count: 21 })).toBe("21 вопрос");
    expect(i18n.t("q.count", "{{count}} questions", { count: 1.5 })).toBe("1.5 вопроса");
  });

  it("falls back to key.other, then the bare key", () => {
    withStrings("en", { "a.other": "{{count}} things", b: "{{count}} b-items" });
    expect(i18n.t("a", "x", { count: 1 })).toBe("1 things");
    expect(i18n.t("b", "x", { count: 3 })).toBe("3 b-items");
  });

  it("ignores suffix keys when count is absent or not a number", () => {
    withStrings("ru", { ...ru, "q.count": "plain" });
    expect(i18n.t("q.count", "x")).toBe("plain");
    expect(i18n.t("q.count", "x", { count: "5" })).toBe("plain");
  });

  it("tolerates a profile-style or unknown locale", () => {
    withStrings("ru:prod", ru);
    expect(i18n.t("q.count", "x", { count: 5 })).toBe("5 вопросов");
    withStrings("not a locale!!", { "a.one": "one", "a.other": "other" });
    expect(i18n.t("a", "x", { count: 1 })).toBe("one");
  });
});

describe("i18n.t plurals — ICU blocks", () => {
  const icu = "{count, plural, =0 {no questions} one {# question} other {# questions}}";

  it("expands an ICU plural fallback with English rules", () => {
    expect(i18n.t("missing", icu, { count: 0 })).toBe("no questions");
    expect(i18n.t("missing", icu, { count: 1 })).toBe("1 question");
    expect(i18n.t("missing", icu, { count: 7 })).toBe("7 questions");
  });

  it("expands an ICU plural value with the locale's rules", () => {
    withStrings("ru", {
      q: "У вас {count, plural, one {# вопрос} few {# вопроса} many {# вопросов} other {# вопроса}}.",
    });
    expect(i18n.t("q", "x", { count: 3 })).toBe("У вас 3 вопроса.");
    expect(i18n.t("q", "x", { count: 11 })).toBe("У вас 11 вопросов.");
  });

  it("interpolates {{vars}} inside branches and supports nesting", () => {
    const s =
      "{{name}}: {count, plural, one {{{count}} file in {dirs, plural, one {# dir} other {# dirs}}} other {# files}}";
    expect(i18n.t("k", s, { name: "Ann", count: 1, dirs: 2 })).toBe("Ann: 1 file in 2 dirs");
    expect(i18n.t("k", s, { name: "Ann", count: 4, dirs: 2 })).toBe("Ann: 4 files");
  });

  it("leaves the block verbatim when the variable is missing or malformed", () => {
    expect(i18n.t("k", icu)).toBe(icu);
    expect(i18n.t("k", "{count, plural, one {x}", { count: 1 })).toBe("{count, plural, one {x}");
  });

  it("works through rich()", () => {
    expect(i18n.rich("k", "<b>{n, plural, one {# item} other {# items}}</b>", {}, { n: 2 })).toBe(
      "<b>2 items</b>",
    );
  });
});
