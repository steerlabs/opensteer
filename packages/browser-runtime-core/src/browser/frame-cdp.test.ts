import { expect, it, vi } from "vitest";
import { FakeCdpSession } from "../test-support/fakes.js";
import type { CdpSession } from "./backend.js";
import { FrameCdpSessions } from "./frame-cdp.js";

it("only detaches a live frame session once", async () => {
  const parent = new FakeCdpSession();
  const opened: CdpSession[] = [];
  const frames = new FrameCdpSessions(parent, (frame) => opened.push(frame), vi.fn());
  await frames.start();
  for (const sessionId of ["ended", "live"]) {
    parent.emit("Target.attachedToTarget", { sessionId, targetInfo: { type: "iframe" } });
  }
  parent.emit("Target.detachedFromTarget", { sessionId: "ended" });
  await opened[0]!.close();
  await opened[1]!.close();
  await opened[1]!.detach();
  await frames.close();
  expect(parent.sent.filter((c) => c.method === "Target.detachFromTarget")).toEqual([
    { method: "Target.detachFromTarget", parameters: { sessionId: "live" } },
  ]);
});
