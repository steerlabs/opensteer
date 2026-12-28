// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useSwitchingAway } from "./switching-away.js";

afterEach(() => vi.useRealTimers());

it("lasts from the Home's word until another Home answers, for a minute at most", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let away: boolean | null = null;
  const Window = ({ of, handsOver }: { of: MockHostClient | null; handsOver: boolean }) => {
    away = useSwitchingAway(of, handsOver);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  const show = (of: MockHostClient | null, handsOver = false) =>
    act(async () => root.render(<Window handsOver={handsOver} of={of} />));
  await show(client);
  expect(away).toBe(false);
  // Its files are only being copied: everything works on.
  await act(async () => client.mockMainComputer("moving-copying"));
  expect(away).toBe(false);
  // The computer Opensteer leaves, or any other: its window hears it from the Home.
  await act(async () => client.mockMainComputer("moving-packing"));
  expect(away).toBe(true);
  await show(null);
  await act(async () => vi.advanceTimersByTime(59_999));
  expect(away).toBe(true);
  await act(async () => vi.advanceTimersByTime(1));
  expect(away).toBe(false);
  // The one it leaves also knows it from itself, with no Home left to say it.
  await show(null, true);
  await show(null);
  expect(away).toBe(true);
  await act(async () => client.mockMainComputer("ok"));
  await show(client);
  expect(away).toBe(false);
  // Stopped, it stays: a connection lost right after that is only lost.
  await act(async () => client.mockMainComputer("moving-packing"));
  await act(async () => client.mockMainComputer("ok"));
  await show(null);
  expect(away).toBe(false);
  await act(async () => root.unmount());
});
