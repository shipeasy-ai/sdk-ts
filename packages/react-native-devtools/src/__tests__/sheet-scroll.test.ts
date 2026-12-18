import { describe, expect, it } from "vitest";
import { createScrollRegistry } from "../sheet-scroll";

describe("createScrollRegistry", () => {
  it("allows both directions when nothing scrollable is mounted", () => {
    const r = createScrollRegistry();
    expect(r.canPullDown()).toBe(true);
    expect(r.canPullUp()).toBe(true);
  });

  it("a freshly mounted scroller is at its top", () => {
    const r = createScrollRegistry();
    r.register({});
    expect(r.canPullDown()).toBe(true);
  });

  it("blocks the sheet drag while any scroller is scrolled down", () => {
    const r = createScrollRegistry();
    const a = {};
    const b = {};
    r.register(a);
    r.register(b);
    r.update(b, 240);
    expect(r.canPullDown()).toBe(false);
    expect(r.canPullUp()).toBe(false);
    r.update(b, 0);
    expect(r.canPullDown()).toBe(true);
  });

  it("treats sub-pixel offsets and iOS overscroll as the top", () => {
    const r = createScrollRegistry();
    const a = {};
    r.register(a);
    r.update(a, 0.5);
    expect(r.canPullDown()).toBe(true);
    r.update(a, -30);
    expect(r.canPullDown()).toBe(true);
  });

  it("a pull-to-refresh list keeps its pull-down, even at the top", () => {
    const r = createScrollRegistry();
    const list = {};
    r.register(list, { ownsPullDown: true });
    expect(r.canPullDown()).toBe(false);
    expect(r.canPullUp()).toBe(true);
  });

  it("forgets an unmounted scroller (no stale offset)", () => {
    const r = createScrollRegistry();
    const list = {};
    r.register(list);
    r.update(list, 500);
    r.unregister(list);
    expect(r.canPullDown()).toBe(true);
  });

  it("re-registering updates the option but keeps the live offset", () => {
    const r = createScrollRegistry();
    const list = {};
    r.register(list);
    r.update(list, 80);
    r.register(list, { ownsPullDown: true });
    r.update(list, 0);
    expect(r.canPullDown()).toBe(false);
    r.register(list, { ownsPullDown: false });
    expect(r.canPullDown()).toBe(true);
  });
});
