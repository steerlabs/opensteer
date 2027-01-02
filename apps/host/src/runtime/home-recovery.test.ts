import { afterEach, expect, it, vi } from "vitest";
import { idleCycle } from "./home-idle.js";

afterEach(() => {
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers();
  const ask = vi.fn(async (kind: string, token: string) => ({
    phase:
      kind === "arm" ? "armed" : kind === "confirm" ? "sleep" : kind === "ready" ? "open" : "wake",
    token,
  }));
  const ports = {
    ask,
    deadline: async () => null,
    close: async () => {},
    reopen: vi.fn(async () => {}),
    pause: () => new Promise<void>((resolve) => setTimeout(resolve, 1000)),
    renew: vi.fn(async (): Promise<boolean | "signed-out"> => false),
    resumeWork: vi.fn(async () => {}),
    ready: () => true,
  };
  return ports;
}

it.each(["confirm", "poll"])("starts the line by 30 seconds despite a hung %s", async (where) => {
  const p = fixture();
  const answer = p.ask.getMockImplementation()!;
  p.ask.mockImplementation((kind, token) =>
    kind === where ? new Promise(() => {}) : answer(kind, token),
  );
  const cycle = idleCycle(p);
  await vi.advanceTimersByTimeAsync(29999);
  expect(p.reopen).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(p.reopen).toHaveBeenCalledOnce();
  expect(p.resumeWork).not.toHaveBeenCalled();
  await cycle;
});

it("limits even a responsive controller wait to 120 seconds, including the last poll", async () => {
  const p = fixture();
  const answer = p.ask.getMockImplementation()!;
  p.ask.mockImplementation(async (kind, token) => {
    if (kind !== "poll") return answer(kind, token);
    if (performance.now() >= 119000) return new Promise(() => {});
    return { phase: "sleep", token };
  });
  const cycle = idleCycle(p);
  await vi.advanceTimersByTimeAsync(119999);
  expect(p.reopen).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(p.reopen).toHaveBeenCalledOnce();
  await cycle;
});

it("keeps the reminder wake until a grant even if the line is ready and the acknowledgement is lost", async () => {
  const p = fixture();
  const answer = p.ask.getMockImplementation()!;
  let lose = true;
  p.ask.mockImplementation(async (kind, token) => {
    if (kind === "ready" && lose) {
      lose = false;
      throw Error("lost");
    }
    return answer(kind, token);
  });
  const finish = await idleCycle(p).catch(() => undefined);
  expect(p.reopen).toHaveBeenCalledOnce();
  expect(p.resumeWork).not.toHaveBeenCalled();
  expect(finish).toBeTypeOf("function");
  expect(await finish!()).toBe(false);
  p.renew.mockResolvedValue(true);
  await expect(finish!()).rejects.toThrow("lost");
  expect(await finish!()).toBe(true);
  expect(p.resumeWork).toHaveBeenCalledOnce();
  expect(p.reopen).toHaveBeenCalledOnce();
});

it("includes closing the old line in the 30 second Account cutoff", async () => {
  const p = fixture();
  p.close = () => new Promise<void>(() => {});
  const cycle = idleCycle(p);
  await vi.advanceTimersByTimeAsync(30000);
  expect(p.reopen).toHaveBeenCalledOnce();
  expect(p.ask).toHaveBeenCalledTimes(1);
  await cycle;
});

it("retries a lost grant independently of route publication", async () => {
  const p = fixture();
  p.ready = () => false;
  const finish = await idleCycle(p);
  expect(await finish!()).toBe(false);
  p.renew.mockResolvedValue(true);
  expect(await finish!()).toBe(false);
  expect(p.resumeWork).toHaveBeenCalledOnce();
  p.ready = () => true;
  expect(await finish!()).toBe(true);
  expect(p.resumeWork).toHaveBeenCalledOnce();
});

it("never resumes work on a signed-out answer", async () => {
  const p = fixture();
  p.renew.mockResolvedValue("signed-out");
  const finish = await idleCycle(p);
  expect(await finish!()).toBe(true);
  expect(p.resumeWork).not.toHaveBeenCalled();
});
