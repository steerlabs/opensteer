import { createId } from "@opensteer/core";
import { PersonalDetailSnapshotSchema } from "@opensteer/protocol/personal-sync";
import type { TranscriptItem } from "@opensteer/protocol/transcript";
import type { HostClient } from "../host/client.js";
import { HttpHostClient } from "../host/host-session-client.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";

const at = "2026-08-16T10:00:00.000Z";
const end = "2026-08-16T10:05:00.000Z";

/**
 * A settled turn with three folded stretches, read by the real client. Every read of a stretch
 * waits in `reads` until the test answers or fails it.
 */
export async function foldedWorkFixture() {
  const seed = new MockHostClient({ latencyMs: 0, places: "absent" });
  const host = new MockPersonalHost(seed);
  const threadId = seed
    .getSnapshot()
    .threads.find(({ title }) => title === "Subagents everywhere")!.id;
  const revision = String(seed.getSnapshot().revision);
  const runId = createId("run");
  const replyId = createId("message");
  const card = (position: number) => ({
    revision,
    position: String(position),
    runId,
    attemptId: null,
    nodeId: null,
    isTurnStart: false,
    createdAt: at,
  });
  const step = (id: string, position: number): Extract<TranscriptItem, { kind: "tool" }> => ({
    ...card(position),
    id,
    kind: "tool",
    toolCallId: id,
    tool: { name: "shell", namespace: "codex" },
    step: { kind: "command", effect: "write" },
    completedAt: end,
    view: { status: "done" },
  });
  const say = (id: typeof replyId, position: number, text: string): TranscriptItem => ({
    ...card(position),
    id,
    messageId: id,
    kind: "message",
    messageKind: "assistant",
    text,
    view: { preview: text, author: "assistant" },
  });
  const stretches = [0, 1, 2].map((index) => ({
    anchor: step(`tool:${index}`, 10 * index + 2),
    hidden: step(`tool:${index}:hidden`, 10 * index + 3),
    note: say(createId("message"), 10 * index + 4, `Note ${index}.`),
  }));
  const { thread } = seed.scopedDetail(threadId)!;
  const detail = PersonalDetailSnapshotSchema.parse({
    thread,
    items: [
      {
        ...card(1),
        id: `run:${runId}`,
        kind: "run",
        replyMessageId: replyId,
        endedAt: end,
        view: { status: "completed" },
      },
      ...stretches.flatMap(({ anchor, note }) => [
        { ...anchor, deferredWork: { itemCount: 1, startedAt: at, endedAt: end } },
        note,
      ]),
      say(replyId, 40, "All done."),
    ],
    activeItems: [],
    pendingRequests: [],
    nextBefore: null,
  });
  seed.scopedDetail = () => detail;
  const reads: { readonly anchorId: string; answer(): void; fail(): void }[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://fixture",
    webSocketFactory: host.connect,
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const query = JSON.parse(url.searchParams.get("input") ?? "{}") as { workAnchorId?: string };
      const stretch = stretches.find(({ anchor }) => anchor.id === query.workAnchorId);
      if (!url.pathname.endsWith("/thread.items.page") || !stretch) return host.fetch(input, init);
      return new Promise((resolve, reject) =>
        reads.push({
          anchorId: stretch.anchor.id,
          answer: () =>
            resolve(
              Response.json({
                ok: true,
                data: {
                  kind: "page",
                  threadId,
                  nodeId: null,
                  revision,
                  items: [stretch.anchor, stretch.hidden],
                  hasMore: false,
                  nextBefore: null,
                },
              }),
            ),
          fail: () => reject(new TypeError("connection lost")),
        }),
      );
    },
  });
  client.activateThread(threadId);
  await client.load();
  const source = client.getThreadTranscript(threadId)!;
  if (!source.getSnapshot().synchronized)
    await new Promise<void>((resolve) => {
      const release = source.subscribe(() => {
        if (!source.getSnapshot().synchronized) return;
        release();
        resolve();
      });
    });
  return {
    client: client as HostClient,
    threadId,
    source,
    anchorIds: stretches.map(({ anchor }) => anchor.id),
    /** Whether the steps of the stretch read by `reads[index]` are in the transcript. */
    landed(index: number) {
      const hidden = `${reads[index]!.anchorId}:hidden`;
      return source.getSnapshot().entries.some(({ id }) => id === hidden);
    },
    reads,
    dispose() {
      client.dispose();
      host.dispose();
    },
  };
}
