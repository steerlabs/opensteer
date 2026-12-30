// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useResumeDelay } from "./use-resume-delay.js";

function Button({
  action,
  agent,
}: {
  action: "stop" | "resume";
  agent?: Parameters<typeof useResumeDelay>[1];
}) {
  const disabled = useResumeDelay(action, agent);
  return createElement("button", { disabled }, action);
}

it("keeps only the remaining delay when another row takes the same spot", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const client = new MockHostClient({ latencyMs: 0 });
  const original = client.getSnapshot();
  const snapshot = vi.spyOn(client, "getSnapshot").mockReturnValue(original);
  const slot = document.createElement("div");
  const root = createRoot(slot);
  const agent = { client, connectionId: "one" };
  function show(action: "stop" | "resume", connection = agent) {
    act(() => root.render(createElement(Button, { action, agent: connection })));
    return slot.querySelector("button")!;
  }
  try {
    const stop = show("stop");
    act(() => root.render(null));
    act(() => void vi.advanceTimersByTime(200));
    const resume = show("resume");
    expect(resume).not.toBe(stop);
    expect(resume.disabled).toBe(true);
    expect(show("resume", { ...agent, connectionId: "two" }).disabled).toBe(false);
    snapshot.mockReturnValue({ ...original, deploymentId: createId("deployment") });
    expect(show("resume").disabled).toBe(false);
    snapshot.mockReturnValue({ ...original, user: { ...original.user!, id: createId("user") } });
    expect(show("resume").disabled).toBe(false);
    snapshot.mockReturnValue(original);
    expect(show("resume").disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(1_299));
    expect(resume.disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(resume.disabled).toBe(false);
    expect(show("stop").disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    snapshot.mockRestore();
    client.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("keeps the original local delay for an unscoped control", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const slot = document.createElement("div");
  const root = createRoot(slot);
  const show = (action: "stop" | "resume") => {
    act(() => root.render(createElement(Button, { action })));
    return slot.querySelector("button")!;
  };
  try {
    expect(show("resume").disabled).toBe(false);
    expect(show("stop").disabled).toBe(false);
    const next = show("resume");
    expect(next.disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(1_500));
    expect(next.disabled).toBe(false);
    show("stop");
    act(() => root.render(null));
    expect(show("resume").disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("waits for a press to end when the stopped agent changes rows", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const client = new MockHostClient({ latencyMs: 0 });
  const slot = document.createElement("div");
  const root = createRoot(slot);
  const agent = { client, connectionId: "one" };
  try {
    act(() => root.render(createElement(Button, { action: "stop", agent })));
    const pointer = { pointerType: "touch", pointerId: 7, bubbles: true };
    act(() => {
      document.dispatchEvent(new PointerEvent("pointerdown", pointer));
    });
    act(() => root.render(null));
    act(() => void vi.advanceTimersByTime(200));
    act(() => root.render(createElement(Button, { action: "resume", agent })));
    const resume = slot.querySelector("button")!;
    expect(resume.disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(1_300));
    expect(resume.disabled).toBe(true);
    act(() => {
      document.dispatchEvent(new PointerEvent("pointerup", pointer));
    });
    act(() => void vi.advanceTimersByTime(299));
    expect(resume.disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(1));
    expect(resume.disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
