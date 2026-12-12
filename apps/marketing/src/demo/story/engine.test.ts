// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Aborted, Clock, Film, type Chapter } from "./engine.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "requestAnimationFrame", "cancelAnimationFrame"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("freezes the film clock while paused and cancels outstanding waits on a cut", async () => {
  const clock = new Clock();
  const first = clock.wait(32);
  const second = clock.wait(64);
  clock.play();
  await vi.advanceTimersByTimeAsync(16);
  clock.pause();
  await vi.advanceTimersByTimeAsync(1000);
  expect(clock.now).toBe(16);
  clock.play();
  await vi.advanceTimersByTimeAsync(32);
  await first;
  expect(clock.now).toBeLessThan(64);
  clock.cut();
  await expect(second).rejects.toBeInstanceOf(Aborted);
  clock.pause();
});

function setup(reducedMotion = false) {
  const viewport = document.createElement("div");
  let width = 800;
  Object.defineProperties(viewport, {
    clientWidth: { get: () => width },
    clientHeight: { value: 600 },
  });
  let resize: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(notify: () => void) {
        resize = notify;
      }
      observe() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe: () => void;
      constructor(notify: (entries: { intersectionRatio: number }[]) => void) {
        this.observe = () => notify([{ intersectionRatio: 1 }]);
      }
    },
  );
  const published: number[] = [];
  const chapters: Chapter[] = ["start", "middle", "end"].map((id) => ({
    id,
    async run(ctx) {
      const mode = ctx.poster ? "still" : ctx.instant ? "replay" : "play";
      ctx.one("span").textContent = [id, mode, ctx.layout].join(" ");
      await ctx.wait(64);
    },
  }));
  const film = new Film({
    viewport,
    render: () => "<span></span>",
    width: 800,
    height: 600,
    layout: (w) => (w < 500 ? "narrow" : "wide"),
    chapters,
    onChapter: (index) => published.push(index),
    reducedMotion,
  });
  return {
    film,
    viewport,
    published,
    async resizeTo(next: number) {
      width = next;
      resize();
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

describe("film playback", () => {
  it("only publishes the newest seek when two reconstructions overlap", async () => {
    const { film, viewport, published } = setup();
    await Promise.all([film.seek(2), film.seek(1)]);
    expect(published).toEqual([1]);
    expect(viewport.textContent).toBe("middle play wide");
    await vi.advanceTimersByTimeAsync(64);
    expect(published).toEqual([1, 2]);
  });

  it("cancels a chapter that finished waiting just as a new seek began", async () => {
    const { film, published } = setup();
    await film.seek(0);
    // Resolve the first wait, then seek before its continuation runs.
    vi.advanceTimersByTime(64);
    await film.seek(2);
    expect(published).toEqual([0, 2]);
  });

  it("holds a selected still while paused and plays that chapter from its start on resume", async () => {
    const { film, viewport } = setup();
    await film.seek(0);
    film.setPaused(true);
    await film.seek(1, { thenPause: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(viewport.textContent).toBe("middle still wide");
    expect(film.clock.now).toBe(0);
    film.setPaused(false);
    await vi.advanceTimersByTimeAsync(48);
    expect(viewport.textContent).toBe("middle play wide");
    await vi.advanceTimersByTimeAsync(32);
    expect(film.chapter).toBe(2);
  });

  it("rescales in place and reframes the same paused chapter when crossing a breakpoint", async () => {
    const { film, viewport, resizeTo } = setup();
    film.setPaused(true);
    await film.seek(1, { thenPause: true });
    const canvas = viewport.firstElementChild;
    await resizeTo(600);
    expect(viewport.firstElementChild).toBe(canvas);
    expect(film.scale).toBe(0.75);
    await resizeTo(400);
    expect(viewport.textContent).toBe("middle still narrow");
    expect(film.paused).toBe(true);
    expect(film.chapter).toBe(1);
  });

  it("starts reduced motion on a still and never advances it automatically", async () => {
    const { film, viewport, published } = setup(true);
    await film.seek(0);
    expect(viewport.textContent).toBe("start still wide");
    await film.seek(2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(published).toEqual([0, 2]);
    expect(viewport.textContent).toBe("end still wide");
    expect(film.clock.now).toBe(0);
  });
});
