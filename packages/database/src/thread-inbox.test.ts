import { createId, threadInputMaxPendingEntries } from "@opensteer/core";
import type { WaitingInputView } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { fitWaitingInput } from "./thread-inbox.js";

const preview = "Compare all the launch attachments";
function waiting(): WaitingInputView {
  const id = createId("message");
  return {
    message: {
      id,
      author: { kind: "human", principalId: "test", userId: createId("user"), displayName: "Test" },
      createdAt: new Date().toISOString(),
      revision: 0,
      preview,
      truncated: false,
      attachments: ["brief.txt", "forecast.csv", "launch.png"].map((name) => ({
        type: "artifact",
        name,
        mediaType: "application/octet-stream",
        artifactId: "a".repeat(64),
        sizeBytes: 1024,
      })),
    },
    input: { messageId: id, state: "pending", queueRank: "1" },
    lease: null,
    canCancel: true,
    canEdit: true,
    canMove: true,
    canSteer: true,
  };
}

it("keeps a short note with its files when the queue has room", () => {
  const view = waiting();
  fitWaitingInput(view, 1, false);
  expect(view.message.preview).toBe(preview);
  expect(view.message.attachments).toHaveLength(3);
  expect(view.message.truncated).toBe(false);
});

it("stays within the queue’s byte budget even with files on every message", () => {
  for (const count of [1, 52, 93, threadInputMaxPendingEntries]) {
    const view = waiting();
    view.message.preview = "🚀".repeat(1000);
    fitWaitingInput(view, count, false);
    expect(Buffer.byteLength(JSON.stringify(view)) * count).toBeLessThanOrEqual(
      900 * threadInputMaxPendingEntries,
    );
    expect(view.message.truncated).toBe(true);
  }
});
