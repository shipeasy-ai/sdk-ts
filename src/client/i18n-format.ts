// Locale-bound formatters for the i18n facade — `i18n.format.date(...)` and
// friends. Every call reads the ACTIVE locale at call time (the profile the
// loader installed, the SSR request's profile, or the configured profile), so
// a profile switch is picked up by the next render with no re-wiring: apps
// re-render on `i18n.onUpdate()` exactly as they already do for `i18n.t()`.
//
// Pure `Intl` — no React, no DOM, no date library. Never throws: a malformed
// locale falls back to the runtime default, an unparseable date renders as
// "Invalid Date" (what `Date#toLocaleString` returns), so a bad value in one
// cell can't take a whole render down.

export type I18nDateInput = Date | number | string;

export interface I18nRelativeOptions extends Intl.RelativeTimeFormatOptions {
  /**
   * Treat `value` as an amount of this unit (`relative(-3, { unit: "day" })` →
   * "3 days ago"), like `Intl.RelativeTimeFormat#format`. Omit it to pass a
   * date: the unit is then picked from the distance to `now`.
   */
  unit?: Intl.RelativeTimeFormatUnit;
  /** Reference instant for a date `value`. Defaults to `Date.now()`. */
  now?: I18nDateInput;
}

export interface I18nFormat {
  /** `Intl.DateTimeFormat` in the active locale. Default: the locale's short numeric date. */
  date(value: I18nDateInput, options?: Intl.DateTimeFormatOptions): string;
  /** Time of day in the active locale. Default fields: `{ hour: "numeric", minute: "2-digit" }`. */
  time(value: I18nDateInput, options?: Intl.DateTimeFormatOptions): string;
  /** `Intl.NumberFormat` in the active locale. */
  number(value: number | bigint, options?: Intl.NumberFormatOptions): string;
  /** A money amount: `currency("EUR")` is required, the rest are `Intl.NumberFormat` options. */
  currency(value: number | bigint, currency: string, options?: Intl.NumberFormatOptions): string;
  /** `Intl.ListFormat` in the active locale. Default: `{ type: "conjunction" }` ("a, b and c"). */
  list(items: Iterable<string>, options?: Intl.ListFormatOptions): string;
  /**
   * "3 days ago" / "in 2 hours" in the active locale. Pass a date (the unit is
   * picked from its distance to `now`) or an amount with `{ unit }`.
   * Default `numeric: "auto"`, so a day back reads "yesterday".
   */
  relative(value: I18nDateInput, options?: I18nRelativeOptions): string;
}

// Formatter construction is the expensive part of Intl; call sites format in
// loops (table cells), so reuse one per (kind, locale, options). Bounded so a
// caller passing ever-changing options can't grow it forever.
const MAX_CACHED = 200;
const _cache = new Map<string, unknown>();

function cached<T>(
  kind: string,
  locale: string | undefined,
  options: object | undefined,
  make: (l: string | undefined) => T,
): T {
  const id = `${kind}|${locale ?? ""}|${options ? JSON.stringify(options) : ""}`;
  const hit = _cache.get(id) as T | undefined;
  if (hit) return hit;
  let fmt: T;
  try {
    fmt = make(locale);
  } catch {
    // A locale Intl rejects (RangeError) — format in the runtime default rather
    // than throw out of a render.
    fmt = make(undefined);
  }
  if (_cache.size >= MAX_CACHED) _cache.clear();
  _cache.set(id, fmt);
  return fmt;
}

function toDate(value: I18nDateInput): Date {
  return value instanceof Date ? value : new Date(value);
}

const INVALID_DATE = "Invalid Date";

// Largest unit first; a value is shown in the first unit it reaches one of.
const RELATIVE_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 365 * 24 * 3600 * 1000],
  ["month", 30 * 24 * 3600 * 1000],
  ["week", 7 * 24 * 3600 * 1000],
  ["day", 24 * 3600 * 1000],
  ["hour", 3600 * 1000],
  ["minute", 60 * 1000],
  ["second", 1000],
];

/** Builds the `i18n.format` namespace over a live locale getter. */
export function createI18nFormat(getLocale: () => string | null): I18nFormat {
  const loc = (): string | undefined => getLocale() ?? undefined;

  const dateTime = (
    value: I18nDateInput,
    options: Intl.DateTimeFormatOptions | undefined,
  ): string => {
    const d = toDate(value);
    if (Number.isNaN(d.getTime())) return INVALID_DATE;
    return cached("dt", loc(), options, (l) => new Intl.DateTimeFormat(l, options)).format(d);
  };

  return {
    date(value, options) {
      return dateTime(value, options);
    },
    time(value, options) {
      // Options that only set e.g. `timeZone` still mean "the time": add the
      // default fields unless the caller picked time fields themselves.
      const o = options ?? {};
      const picksFields =
        o.timeStyle ?? o.dateStyle ?? o.hour ?? o.minute ?? o.second ?? o.fractionalSecondDigits;
      return dateTime(value, picksFields ? o : { hour: "numeric", minute: "2-digit", ...o });
    },
    number(value, options) {
      return cached("num", loc(), options, (l) => new Intl.NumberFormat(l, options)).format(value);
    },
    currency(value, currency, options) {
      const opts: Intl.NumberFormatOptions = {
        ...options,
        style: "currency",
        currency,
      };
      return cached("num", loc(), opts, (l) => new Intl.NumberFormat(l, opts)).format(value);
    },
    list(items, options) {
      const opts: Intl.ListFormatOptions = { type: "conjunction", ...options };
      return cached("list", loc(), opts, (l) => new Intl.ListFormat(l, opts)).format(
        Array.from(items),
      );
    },
    relative(value, options) {
      const { unit, now, ...rest } = options ?? {};
      const opts: Intl.RelativeTimeFormatOptions = { numeric: "auto", ...rest };
      const rtf = cached("rel", loc(), opts, (l) => new Intl.RelativeTimeFormat(l, opts));
      if (unit) return rtf.format(Number(value), unit);
      const target = toDate(value).getTime();
      const ref = now === undefined ? Date.now() : toDate(now).getTime();
      if (Number.isNaN(target) || Number.isNaN(ref)) return INVALID_DATE;
      const diff = target - ref;
      for (const [u, ms] of RELATIVE_UNITS) {
        if (Math.abs(diff) >= ms || u === "second") return rtf.format(Math.round(diff / ms), u);
      }
      return rtf.format(0, "second");
    },
  };
}

// Profiles are named `<locale>:<env>` (`ru:prod`, `pt-BR:staging`), so the
// profile says which language it serves. Same rule as the CDN loader and
// core's i18nLocaleFromProfile in the shipeasy monorepo: a name whose head
// isn't a BCP 47-shaped tag (a custom `marketing` profile) names no locale.
const LOCALE_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
export function localeFromProfile(profile: string | null | undefined): string | null {
  const head = (profile ?? "").split(":")[0] ?? "";
  return LOCALE_TAG.test(head) ? head : null;
}
