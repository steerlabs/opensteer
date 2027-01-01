// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import { controlledClientSession } from "@opensteer/client/test-support";
import { createId, SequenceSchema } from "@opensteer/core";
import type { ThreadMessagePage } from "@opensteer/protocol";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { ThreadFind } from "./thread-find.js";
import { Refusal } from "./use-action.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const threadId = createId("thread");

function page(text?: string, nextBefore: string | null = null): ThreadMessagePage {
  const messages: ThreadMessagePage["messages"] = [];
  if (text) {
    messages.push({
      threadId,
      id: createId("message"),
      sequence: SequenceSchema.parse("1"),
      author: { kind: "human", displayName: "Alex", principalId: "alex" },
      kind: "input",
      content: [{ type: "text", text }],
      createdAt: "2026-12-01T10:00:00.000Z",
      runId: null,
    });
  }
  return {
    threadId,
    messages,
    window: {
      threadId,
      itemCount: messages.length,
      byteCount: text?.length ?? 0,
      hasMore: !!nextBefore,
      nextBefore,
    },
  };
}

function mountFind() {
  const search = vi.fn<HostClient["searchThreadMessages"]>();
  const client = {
    connection: controlledClientSession().connection,
    searchThreadMessages: search,
  } as unknown as HostClient;
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  onTestFinished(() => {
    act(() => root.unmount());
    node.remove();
  });
  const onClose = vi.fn();
  const onJump = vi.fn<(messageId: string) => Promise<void>>();
  const render = (id: string) => {
    act(() => {
      root.render(<ThreadFind client={client} onClose={onClose} onJump={onJump} threadId={id} />);
    });
  };
  render(threadId);
  const input = () => node.querySelector("input")!;
  const edit = (value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input(),
        value,
      );
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const press = async (key: string) => {
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  };
  return { node, search, render, input, edit, press, onClose, onJump };
}

it("keeps the focused match and its next page when an earlier Find returns empty", async () => {
  const { node, search, edit, press, onClose } = mountFind();
  const first = Promise.withResolvers<ThreadMessagePage>();
  search.mockReturnValueOnce(first.promise).mockResolvedValueOnce(page("Meet at noon", "earlier"));

  edit("pineapple");
  await press("Enter");
  edit("noon");
  await press("Enter");
  expect(search).toHaveBeenLastCalledWith({ threadId, query: "noon" });
  await press("ArrowDown");
  const row = node.querySelector("[data-find-result]");
  expect(row?.textContent).toContain("Meet at noon");
  expect(document.activeElement).toBe(row);

  await act(async () => first.resolve(page()));
  expect(node.querySelector('[role="status"]')).toBeNull();
  expect(document.activeElement).toBe(row);
  expect(node.textContent).toContain("Older matches");
  await press("Escape");
  expect(onClose).toHaveBeenCalledOnce();
});

it("ignores a late older page after refining to a query with no matches", async () => {
  const { node, search, edit, press } = mountFind();
  const older = Promise.withResolvers<ThreadMessagePage>();
  search
    .mockResolvedValueOnce(page("Meet at noon", "earlier"))
    .mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce(page());
  edit("noon");
  await press("Enter");
  await act(async () => node.querySelector<HTMLButtonElement>(".sidebar__load-more")!.click());
  expect(search).toHaveBeenLastCalledWith({ threadId, query: "noon", before: "earlier" });

  edit("pineapple");
  expect(node.querySelector("[data-find-result]")).toBeNull();
  expect(node.querySelector(".sidebar__load-more")).toBeNull();
  await press("Enter");
  await act(async () => older.resolve(page("Yesterday at noon", "even-earlier")));
  expect(node.querySelector('[role="status"]')?.textContent).toBe("No matching messages.");
  expect(node.querySelector("[data-find-result]")).toBeNull();
});

it("keeps the latest Enter busy and shows only its error until the next retry", async () => {
  const { node, search, edit, press } = mountFind();
  const first = Promise.withResolvers<ThreadMessagePage>();
  const second = Promise.withResolvers<ThreadMessagePage>();
  search
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValueOnce(page("Meet at noon"));
  edit("noon");
  await press("Enter");
  await press("Enter");
  expect(search).toHaveBeenCalledTimes(2);
  await act(async () => first.reject(new Refusal("Old failure.")));
  expect(node.textContent).toContain("Searching…");
  expect(node.querySelector('[role="alert"]')).toBeNull();
  await act(async () => second.reject(new Refusal("Try again.")));
  expect(node.querySelector('[role="alert"]')?.textContent).toBe("Try again.");
  await press("Enter");
  expect(node.querySelector('[role="alert"]')).toBeNull();
  expect(node.textContent).toContain("Meet at noon");
});

it.each(["clearing the field", "switching tasks"])(
  "drops an outstanding Find and its busy state after %s",
  async (action) => {
    const { node, search, edit, press, render, input } = mountFind();
    const first = Promise.withResolvers<ThreadMessagePage>();
    search.mockReturnValueOnce(first.promise);
    edit("noon");
    await press("Enter");
    if (action === "clearing the field") edit("");
    else render(createId("thread"));
    expect(input().value).toBe("");
    expect.soft(node.textContent).not.toContain("Searching…");
    await act(async () => first.resolve(page("Old task at noon")));
    expect(node.querySelector("[data-find-result]")).toBeNull();
  },
);

it("keeps a newer search error when an earlier result finishes opening", async () => {
  const { node, search, edit, press, onJump } = mountFind();
  const opened = Promise.withResolvers<void>();
  onJump.mockReturnValueOnce(opened.promise);
  search
    .mockResolvedValueOnce(page("Meet at noon"))
    .mockRejectedValueOnce(new Refusal("Try again."));
  edit("noon");
  await press("Enter");
  await act(async () => node.querySelector<HTMLButtonElement>("[data-find-result]")!.click());
  expect(onJump).toHaveBeenCalledOnce();
  edit("pineapple");
  await press("Enter");
  await act(async () => opened.resolve());
  expect(node.querySelector('[role="alert"]')?.textContent).toBe("Try again.");
});
