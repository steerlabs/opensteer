import { expect, vi } from "vitest";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import type { BrowserService } from "./browser-service.js";

type Attachment = Awaited<ReturnType<BrowserService["attachCdpForAgent"]>>;

/** A real attachment, with a test browser that holds the answer to opening a page. */
export async function checkAttachment(
  attachment: Attachment,
  targetId: string,
  writes: () => number,
  end: () => "answered" | "unknown",
) {
  const open = { method: "Target.createTarget", parameters: { url: "about:blank" } };
  await expect(attachment.dispatch(open, undefined, AbortSignal.abort())).rejects.toThrow();
  const tabs = await attachment.request({ method: "Target.getTargets" });
  expect(tabs).toMatchObject({ targetInfos: [{ targetId }] });
  expect(writes()).toBe(0);

  const { result } = await attachment.dispatch(open);
  await vi.waitFor(() => expect(writes()).toBe(1));
  // The cloud drops its socket on close. A Runner's shared transport can still
  // deliver the browser's actual answer. Neither may redo an unanswered write.
  if (end() === "answered") await expect(result).resolves.toMatchObject({ targetId: "new-page" });
  else {
    const error = await result.then(
      () => {
        throw new Error("The lost answer was reported as a success");
      },
      (reason: unknown) => reason,
    );
    if (!(error instanceof OperationOutcomeUnknown))
      expect(error).toMatchObject({ reason: "outcome-unknown" });
  }
  attachment.close();
  attachment.close();
  await expect(attachment.dispatch(open)).rejects.toThrow();
  expect(writes()).toBe(1);
}

/** The browser took the input, then its frame left without an acknowledgement. */
export async function checkDepartedInput(attachment: Attachment, targetId: string) {
  const { sessionId } = (await attachment.request({
    method: "Target.attachToTarget",
    parameters: { targetId, flatten: true },
  })) as { sessionId: string };
  const { result } = await attachment.dispatch(
    { sessionId, method: "Input.dispatchKeyEvent", parameters: { type: "keyDown", key: "Enter" } },
    { maxBytes: 65536, maxDepth: 16, maxEntries: 64 },
  );
  await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  await expect(
    attachment.request({ method: "Runtime.evaluate", parameters: { expression: "1" }, sessionId }),
  ).resolves.toEqual({});
}
