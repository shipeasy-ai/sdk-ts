import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * `@shipeasy/sdk` has NO dependencies on a framework and NO peer dependencies —
 * an app that installs it to read a flag must never be made to resolve Next.js.
 * The server entry still carries a Next-only ambient fallback (`next/headers`,
 * for Next apps that never pass `opts.cookies`), and the try/catch around it only
 * covers the RUNTIME half: a statically analysable `next/headers` specifier is
 * resolved by Rollup/Vite while bundling a non-Next app, failing the build
 * outright, long before any catch can run.
 *
 * These tests bundle the EMITTED files (what a consumer installs — the source is
 * not what ships, and esbuild folds the deliberately split specifier back into a
 * literal before the `unfold-next-headers` tsup plugin re-splits it) the way a
 * non-Next server app would, and assert they come out clean. The control case
 * proves the bundler would in fact have caught a regression.
 *
 * The other half of the contract — that a real Next app STILL gets its ambient
 * cookie read, on both webpack and Turbopack — cannot be covered here; it needs a
 * real `next build`. Re-run that by hand if you touch `loadNextHeaders`.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_BUNDLE = resolve(root, "dist/server/index.mjs");
const CLIENT_BUNDLE = resolve(root, "dist/client/index.mjs");

/** Bundle `entry` the way a non-Next Node/Workers app would: nothing externalised,
 *  so every specifier the SDK names has to resolve. Resolves on success. */
async function bundleAsNonNextApp(entry: string): Promise<void> {
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: entry,
      write: false,
      minify: false,
      reportCompressedSize: false,
    },
  });
}

describe("bundler portability", () => {
  // These assert on the emitted files, so they need a build. CI builds first,
  // but a bare `vitest run` in a clean checkout must not fail for step-order
  // reasons — build on demand when dist isn't there.
  beforeAll(() => {
    if (existsSync(SERVER_BUNDLE) && existsSync(CLIENT_BUNDLE)) return;
    execFileSync("pnpm", ["run", "build"], { cwd: root, stdio: "inherit" });
  }, 180_000);

  it("keeps the next/headers specifier unanalysable in the emitted bundle", () => {
    // The server build is code-split, so the import lives in a shared chunk:
    // check every emitted file, per format.
    for (const ext of [".mjs", ".js"]) {
      const files = readdirSync(resolve(root, "dist/server")).filter((f) => f.endsWith(ext));
      const codes = files.map((f) => readFileSync(resolve(root, "dist/server", f), "utf8"));
      // CJS code-splitting lowers the dynamic import to require(); the split
      // concatenation is what matters either way.
      const split = ext === ".mjs" ? ['import("next" + "/headers")'] : ['import("next" + "/headers")', 'require("next" + "/headers")'];
      expect(
        codes.some((c) => split.some((s) => c.includes(s))),
        `no ${ext} file carries the split specifier`,
      ).toBe(true);
      for (const [i, code] of codes.entries()) {
        expect(code, `${files[i]} has a foldable next/headers literal`).not.toMatch(
          /(import|require)\("next\/headers"\)/,
        );
      }
    }
  });

  it("bundles the server entry into a non-Next app with no framework resolution", async () => {
    await expect(bundleAsNonNextApp(SERVER_BUNDLE)).resolves.toBeUndefined();
  }, 60_000);

  it("bundles the client entry into a non-Next app with no framework resolution", async () => {
    await expect(bundleAsNonNextApp(CLIENT_BUNDLE)).resolves.toBeUndefined();
  }, 60_000);

  it("would have caught the regression: an analysable next/headers fails the same build", async () => {
    await expect(
      bundleAsNonNextApp(resolve(root, "src/__tests__/fixtures/next-headers-literal.ts")),
    ).rejects.toThrow(/failed to resolve import "next\/headers"/i);
  }, 60_000);
});
