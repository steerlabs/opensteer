// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ThreadFind } from "./thread-find.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

const author = { kind: "human" as const, displayName: "Alex", userId: createId("user") };
const threadId = createId("thread");

function message(id: string, sequence: string, createdAt: string, text: string) {
  return {
    id,
    threadId,
    sequence,
    author,
    kind: "assistant" as const,
    content: [{ type: "text" as const, text }],
    createdAt,
    runId: null,
  };
}

it("lists conversation matches newest first and keeps descending order across Older matches", async () => {
  const searchThreadMessages = vi.fn(async (input: { before?: string }) =>
    input.before
      ? {
          threadId,
          messages: [
            message("msg_1", "1", "2026-12-01T10:00:00.000Z", "First invoice note"),
            message("msg_2", "2", "2026-12-10T10:00:00.000Z", "Second invoice note"),
          ],
          window: {
            threadId,
            byteCount: 2,
            itemCount: 2,
            hasMore: false,
            nextBefore: null,
          },
        }
      : {
          threadId,
          messages: [
            message("msg_3", "3", "2026-12-20T10:00:00.000Z", "Third invoice note"),
            message("msg_4", "4", "2026-12-26T10:00:00.000Z", "Fourth invoice note"),
          ],
          window: {
            threadId,
            byteCount: 2,
            itemCount: 2,
            hasMore: true,
            nextBefore: "before-3",
          },
        },
  );
  const client = {
    connection: controlledClientSession().connection,
    searchThreadMessages,
  } as unknown as HostClient;

  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  act(() => {
    root.render(
      <ThreadFind
        client={client}
        onClose={() => undefined}
        onJump={async () => undefined}
        threadId={threadId}
      />,
    );
  });

  const input = node.querySelector<HTMLInputElement>('input[aria-label="Find in conversation"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "invoice",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const findButton = [...node.querySelectorAll("button")].find(
    (button) => button.textContent === "Find",
  )!;
  await act(async () => {
    findButton.click();
  });

  const excerpts = () =>
    [...node.querySelectorAll(".thread-find__result-excerpt")].map((el) => el.textContent);

  expect(excerpts()).toEqual(["Fourth invoice note", "Third invoice note"]);

  const olderButton = [...node.querySelectorAll("button")].find(
    (button) => button.textContent === "Older matches",
  )!;
  await act(async () => {
    olderButton.click();
  });

  expect(excerpts()).toEqual([
    "Fourth invoice note",
    "Third invoice note",
    "Second invoice note",
    "First invoice note",
  ]);
});
