import { createId } from "@opensteer/core";
import { isRealtimeFrameMetadata, RealtimeFrameDiagnosticSchema } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { HttpHostClient } from "./host-session-client.js";

/** What a client reports of `frame`, sent to it on its open socket. */
async function reported(frame: unknown, broken?: Error) {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const reportRealtimeFrame = vi.fn();
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: (input, init) => host.fetch(input, init),
    reconnectBaseDelayMs: 0,
    reportRealtimeFrame,
    webSocketFactory: host.connect,
  });
  try {
    await client.load();
    if (broken)
      vi.spyOn(client.browserHistory, "changed").mockImplementation(() => {
        throw broken;
      });
    for (const socket of host.sockets) socket.deliver(frame as never);
    await vi.waitFor(() => expect(reportRealtimeFrame).toHaveBeenCalled());
    const record = RealtimeFrameDiagnosticSchema.parse(reportRealtimeFrame.mock.calls[0]![0]);
    // The desktop app writes down only what this admits.
    expect(isRealtimeFrameMetadata(record)).toBe(true);
    return record;
  } finally {
    client.dispose();
    host.dispose();
  }
}

it("says which of the wire's fields did not read, and none of what the frame held", async () => {
  const record = await reported({
    type: "host.resource",
    subscriptionId: "shell",
    generation: "private words",
    revisions: {},
  });
  expect(record).toMatchObject({ category: "schema", envelopeType: "host.resource" });
  expect(record.issuePaths).toContain("generation");
  expect(JSON.stringify(record)).not.toContain("private words");
});

it("says where in this app a frame that read well failed, without the error's words", async () => {
  const words =
    "private words\n    at private words (app://opensteer/assets/private-DQlB0Nxi.js:1:2)";
  const broken = new TypeError(words);
  broken.stack = `TypeError: ${words}\n    at apply (app://opensteer/assets/app-DQlB0Nxi.js:3:4)`;
  const record = await reported(
    { type: "host.browser-history-changed", profileId: createId("browserProfile") },
    broken,
  );
  expect(record).toMatchObject({
    category: "apply",
    envelopeType: "host.browser-history-changed",
    errorFrames: ["app-DQlB0Nxi.js:3:4"],
    errorName: "TypeError",
  });
  expect(JSON.stringify(record)).not.toContain("private");
});
