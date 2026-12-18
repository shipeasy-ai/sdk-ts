import { describe, expect, it } from "vitest";
import { createDraftStore, isDraftDirty } from "../form-draft";

const shot = { uri: "file:///shot.png", filename: "shot.png" } as never;

describe("isDraftDirty", () => {
  it("an untouched form is clean", () => {
    expect(isDraftDirty(null)).toBe(false);
    expect(
      isDraftDirty({ values: { title: "", stepsToReproduce: "", actualResult: "" }, screenshot: null }),
    ).toBe(false);
  });

  it("whitespace alone is not worth guarding", () => {
    expect(isDraftDirty({ values: { title: "   \n" }, screenshot: null })).toBe(false);
  });

  it("any typed text makes it dirty", () => {
    expect(isDraftDirty({ values: { title: "", actualResult: "crash on save" }, screenshot: null })).toBe(
      true,
    );
  });

  it("an attached screenshot alone makes it dirty", () => {
    expect(isDraftDirty({ values: { title: "" }, screenshot: shot })).toBe(true);
  });

  it("ignores non-text values (auto-attached context)", () => {
    expect(isDraftDirty({ values: { title: "", context: { platform: "ios" } }, screenshot: null })).toBe(
      false,
    );
  });
});

describe("createDraftStore", () => {
  it("keeps a dirty draft per form kind", () => {
    const s = createDraftStore();
    s.set("bug", { values: { title: "Login spins" }, screenshot: null });
    expect(s.get("bug")?.values.title).toBe("Login spins");
    expect(s.has("feature")).toBe(false);
  });

  it("saving a clean form clears the slot instead of keeping an empty draft", () => {
    const s = createDraftStore();
    s.set("bug", { values: { title: "Login spins" }, screenshot: null });
    s.set("bug", { values: { title: "" }, screenshot: null });
    expect(s.get("bug")).toBeNull();
  });

  it("snapshots the values (later edits to the source don't leak in)", () => {
    const s = createDraftStore();
    const values: Record<string, unknown> = { title: "one" };
    s.set("feature", { values, screenshot: null });
    values.title = "two";
    expect(s.get("feature")?.values.title).toBe("one");
  });

  it("clear drops the draft", () => {
    const s = createDraftStore();
    s.set("bug", { values: { title: "x" }, screenshot: shot });
    s.clear("bug");
    expect(s.has("bug")).toBe(false);
  });
});
