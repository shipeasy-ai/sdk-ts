// Message formatting for `i18n.t()` — the ICU MessageFormat subset every
// Shipeasy renderer implements identically: this file, the CDN loader's
// `window.i18n.t` (shipeasy monorepo, packages/worker/src/sdk/static-loaders.ts)
// and the server SDKs. The cross-renderer contract is the golden vectors in
// `src/__tests__/fixtures/i18n-message-vectors.json` (vendored from the
// monorepo's packages/core/src/i18n/__fixtures__/ — never edit the copy).
//
//   {{name}}                         legacy interpolation (String(value))
//   {name}                           ICU simple argument (String(value))
//   {n, number}                      locale number; styles: integer, percent
//   {d, date} / {d, time}            locale date / time of day; styles:
//                                    short, medium, long, full
//   {n, plural, [offset:k] =0 {…} one {…} other {…}}
//   {n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}
//   {g, select, female {…} male {…} other {…}}
//   #                                inside a plural/selectordinal branch: the
//                                    number (minus offset), locale-formatted
//
// Branch bodies are messages themselves, so blocks nest. Variable VALUES are
// never parsed — a value containing braces renders as-is.
//
// Never throws. An argument whose variable is missing (null/undefined), whose
// value can't be formatted, or whose block doesn't parse (unbalanced braces,
// unknown type, no matching branch and no `other`) renders as its own source
// text, verbatim — the same rule `{{name}}` has always followed. Braces that
// don't open an argument (`{"a":1}`, a lone `{`) are literal text. There is no
// apostrophe quoting: `'{'` is a quote, a brace and a quote.

import { createI18nFormat, type I18nDateInput, type I18nFormat } from "./i18n-format";

export type I18nMessageValue = string | number | Date | null | undefined;
export type I18nMessageVariables = Record<string, I18nMessageValue>;

const LOCALE_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/** `ru:prod` → `ru`; a missing or malformed tag → `en`. */
export function messageLocale(locale: string | null | undefined): string {
  const head = (locale ?? "").split(":")[0] ?? "";
  return LOCALE_TAG.test(head) ? head : "en";
}

const _rules = new Map<string, Intl.PluralRules>();

/** CLDR plural category of `n` (`cardinal` by default) for `locale`. */
export function pluralCategory(
  locale: string | null | undefined,
  n: number,
  type: Intl.PluralRuleType = "cardinal",
): string {
  const loc = messageLocale(locale);
  const id = `${type}|${loc}`;
  let rules = _rules.get(id);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(loc, { type });
    } catch {
      // A tag Intl rejects — English rules beat throwing in render.
      rules = new Intl.PluralRules("en", { type });
    }
    _rules.set(id, rules);
  }
  return rules.select(n);
}

// Read a balanced `{...}` starting at `open` (which must be `{`). Returns the
// inner text and the index just past the closing brace, or null if unbalanced.
function readBraced(s: string, open: number): { body: string; end: number } | null {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 123 /* { */) depth++;
    else if (ch === 125 /* } */) {
      depth--;
      if (depth === 0) return { body: s.slice(open + 1, i), end: i + 1 };
    }
  }
  return null;
}

// `{{name}}` at the cursor.
const LEGACY_ARG = /\{\{(\w+)\}\}/y;
// The head of an argument: `name`, optionally `, type`, optionally `, rest`.
const ARG_HEAD = /^\s*(\w+)\s*(?:,\s*(\w+)\s*(?:,([\s\S]*))?)?$/;
const WS = /\s/;

/** `selector {body}` pairs of a plural/select block, or null if malformed. */
function parseBranches(
  spec: string,
  allowOffset: boolean,
): { branches: Map<string, string>; offset: number } | null {
  const branches = new Map<string, string>();
  let offset = 0;
  let i = 0;
  while (i < spec.length) {
    while (i < spec.length && WS.test(spec[i]!)) i++;
    if (i >= spec.length) break;
    const selStart = i;
    while (i < spec.length && spec[i] !== "{" && !WS.test(spec[i]!)) i++;
    const selector = spec.slice(selStart, i);
    if (allowOffset && branches.size === 0 && selector.startsWith("offset:")) {
      const k = Number(selector.slice(7));
      if (!Number.isFinite(k)) return null;
      offset = k;
      continue;
    }
    while (i < spec.length && WS.test(spec[i]!)) i++;
    const br = spec[i] === "{" ? readBraced(spec, i) : null;
    if (!selector || !br) return null;
    if (!branches.has(selector)) branches.set(selector, br.body);
    i = br.end;
  }
  return branches.size > 0 ? { branches, offset } : null;
}

function toNumber(v: I18nMessageValue): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function toDate(v: I18nMessageValue): I18nDateInput | undefined {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v;
  if (typeof v === "number" || typeof v === "string") {
    return Number.isNaN(new Date(v).getTime()) ? undefined : v;
  }
  return undefined;
}

const DATE_STYLES = new Set(["short", "medium", "long", "full"]);

interface Ctx {
  vars: I18nMessageVariables;
  locale: string;
  fmt: () => I18nFormat;
}

function renderArg(
  body: string,
  source: string,
  ctx: Ctx,
  pound: string | undefined,
): string | undefined {
  const head = ARG_HEAD.exec(body);
  if (!head) return undefined; // not an argument: caller treats `{` as text
  const [, name, type, rest] = head;
  const v = ctx.vars[name!];
  if (v === null || v === undefined) return source;
  const style = (rest ?? "").trim();
  switch (type) {
    case undefined:
      return rest === undefined ? String(v) : source;
    case "number": {
      const n = toNumber(v);
      if (n === undefined) return source;
      const opts: Intl.NumberFormatOptions | undefined =
        style === "integer"
          ? { maximumFractionDigits: 0 }
          : style === "percent"
            ? { style: "percent" }
            : undefined;
      return ctx.fmt().number(n, opts);
    }
    case "date":
    case "time": {
      const d = toDate(v);
      if (d === undefined) return source;
      const s = DATE_STYLES.has(style) ? (style as Intl.DateTimeFormatOptions["dateStyle"]) : null;
      if (type === "date") return ctx.fmt().date(d, s ? { dateStyle: s } : undefined);
      return ctx.fmt().time(d, s ? { timeStyle: s } : undefined);
    }
    case "plural":
    case "selectordinal": {
      const n = toNumber(v);
      if (n === undefined || rest === undefined) return source;
      const parsed = parseBranches(rest, type === "plural");
      if (!parsed) return source;
      const { branches, offset } = parsed;
      const shown = n - offset;
      const chosen =
        branches.get(`=${n}`) ??
        branches.get(
          pluralCategory(ctx.locale, shown, type === "plural" ? "cardinal" : "ordinal"),
        ) ??
        branches.get("other");
      if (chosen === undefined) return source;
      return render(chosen, ctx, ctx.fmt().number(shown));
    }
    case "select": {
      if (rest === undefined) return source;
      const parsed = parseBranches(rest, false);
      if (!parsed) return source;
      const chosen = parsed.branches.get(String(v)) ?? parsed.branches.get("other");
      if (chosen === undefined) return source;
      return render(chosen, ctx, pound);
    }
    default:
      return source;
  }
}

function render(s: string, ctx: Ctx, pound: string | undefined): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "#" && pound !== undefined) {
      out += pound;
      i++;
      continue;
    }
    if (ch !== "{") {
      // Copy the run of plain text up to the next special character.
      let j = i + 1;
      while (j < s.length && s[j] !== "{" && !(s[j] === "#" && pound !== undefined)) j++;
      out += s.slice(i, j);
      i = j;
      continue;
    }
    LEGACY_ARG.lastIndex = i;
    const legacy = LEGACY_ARG.exec(s);
    if (legacy) {
      const v = ctx.vars[legacy[1]!];
      out += v === null || v === undefined ? legacy[0] : String(v);
      i += legacy[0].length;
      continue;
    }
    const block = readBraced(s, i);
    const rendered = block ? renderArg(block.body, s.slice(i, block.end), ctx, pound) : undefined;
    if (block && rendered !== undefined) {
      out += rendered;
      i = block.end;
    } else {
      out += "{";
      i++;
    }
  }
  return out;
}

/**
 * Format one message: interpolate `{{name}}` / `{name}` and expand ICU
 * number/date/time/plural/selectordinal/select arguments for `locale`
 * (a BCP 47 tag or a `<locale>:<env>` profile name).
 */
export function formatMessage(
  message: string,
  variables: I18nMessageVariables | undefined,
  locale: string | null | undefined,
): string {
  if (message.indexOf("{") === -1) return message;
  const loc = messageLocale(locale);
  let fmt: I18nFormat | undefined;
  return render(
    message,
    {
      vars: variables ?? {},
      locale: loc,
      fmt: () => (fmt ??= createI18nFormat(() => loc)),
    },
    undefined,
  );
}
