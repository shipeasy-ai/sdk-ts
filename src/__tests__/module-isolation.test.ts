import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The modular contract: an app that imports `core` + ONE module entry must get
 * none of the other modules' code in its bundle. These tests bundle the EMITTED
 * per-module entries (what a consumer installs) exactly as an app would —
 * `import * as` both, so every export survives tree-shaking — and assert that
 * each other module's signature strings are absent.
 *
 * Signatures are runtime strings only that module's code contains (endpoints,
 * metric names, log messages), so they survive minification-free bundling and
 * don't depend on identifier names.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

type Side = "server" | "client";

const SIGNATURES: Record<Side, Record<string, string[]>> = {
  server: {
    rules: ["/sdk/flags"],
    flags: ['emit("gate"'],
    experiments: ["/sdk/experiments", 'emit("experiment"'],
    events: ['type: "metric"'],
    errors: ["see() called before"],
    i18n: ["/sdk/i18n/strings"],
  },
  client: {
    release: ["/sdk/evaluate"],
    flags: ['emit("gate"'],
    experiments: ['emit("experiment"'],
    events: ["__auto_lcp", "__auto_session_active"],
    errors: ["see() called before", "X-SE-Correlation"],
    i18n: ["/sdk/i18n/loader.js"],
    "bug-reports": ["/cli/report"],
  },
};

/** Shared internals a module legitimately pulls in with it. */
const ALLOWED: Record<Side, Record<string, string[]>> = {
  server: { flags: ["rules"], experiments: ["rules"] },
  client: { flags: ["release"], experiments: ["release"] },
};

const MODULES: Record<Side, string[]> = {
  server: ["flags", "experiments", "events", "errors", "i18n"],
  client: ["flags", "experiments", "events", "errors", "i18n", "bug-reports"],
};

let tmp: string;

async function bundle(side: Side, entries: string[]): Promise<string> {
  const lines = entries.map(
    (e, i) => `import * as m${i} from ${JSON.stringify(resolve(root, `dist/${side}/${e}.mjs`))};`,
  );
  lines.push(`globalThis.__keep = [${entries.map((_, i) => `m${i}`).join(", ")}];`);
  const file = join(tmp, `${side}-${entries.join("-")}.mjs`);
  writeFileSync(file, lines.join("\n"));
  const out = await build({
    root,
    configFile: false,
    logLevel: "silent",
    ssr: { noExternal: true, target: "node" },
    build: { ssr: file, write: false, minify: false, reportCompressedSize: false },
  });
  const outputs = (Array.isArray(out) ? out : [out]) as { output: { code?: string }[] }[];
  const code = outputs.flatMap((o) => o.output.map((c) => c.code ?? "")).join("\n");
  // Comments are not code — a doc comment in core may name another module's endpoint.
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("module isolation (emitted entries)", () => {
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "se-isolation-"));
    if (existsSync(resolve(root, "dist/client/bug-reports.mjs"))) return;
    execFileSync("pnpm", ["run", "build"], { cwd: root, stdio: "inherit" });
  }, 180_000);

  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  for (const side of ["server", "client"] as const) {
    it(`${side}/core alone carries no module code`, async () => {
      const code = await bundle(side, ["core"]);
      for (const [mod, sigs] of Object.entries(SIGNATURES[side])) {
        for (const sig of sigs) expect(code, `${side}/core contains ${mod} (${sig})`).not.toContain(sig);
      }
    }, 60_000);

    for (const mod of MODULES[side]) {
      it(`${side}/core + ${side}/${mod} carries only ${mod}`, async () => {
        const code = await bundle(side, ["core", mod]);
        const allowed = new Set([mod, ...(ALLOWED[side][mod] ?? [])]);
        for (const [other, sigs] of Object.entries(SIGNATURES[side])) {
          if (allowed.has(other)) continue;
          for (const sig of sigs) {
            expect(code, `${side}/${mod} bundle contains ${other} (${sig})`).not.toContain(sig);
          }
        }
        // And the module itself is really in there (the signature is live).
        const own = SIGNATURES[side][mod]!;
        expect(own.some((s) => code.includes(s)), `${side}/${mod} signature missing`).toBe(true);
      }, 60_000);
    }

    it(`${side} barrel still carries every module`, async () => {
      const code = await bundle(side, ["index"]);
      for (const [mod, sigs] of Object.entries(SIGNATURES[side])) {
        expect(sigs.some((s) => code.includes(s)), `${side} barrel lacks ${mod}`).toBe(true);
      }
    }, 60_000);
  }
});
