// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import { createId, ThreadIdSchema, type ThreadId } from "@opensteer/core";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { mount, typeInto } from "./workspace/workspace.interaction.test-support.js";

it("shows searching while waiting, failure when unreachable, and nothing matches only after Home confirms", async () => {
  type SearchResult = Awaited<ReturnType<HostClient["rpc"]["tasks.search"]>>;
  let resolveSearch!: (value: SearchResult) => void;
  let rejectSearch!: (error: Error) => void;
  let targetThreadId!: ThreadId;
  const searchRpc = vi.fn(
    ({ query }: { readonly query: string }) =>
      new Promise<SearchResult>((resolve, reject) => {
        if (query === "offlineword") rejectSearch = reject;
        else resolveSearch = resolve;
      }),
  );

  await mount("/", {
    hostClient: (host) => {
      targetThreadId = ThreadIdSchema.parse(host.getSnapshot().tasks!.entries[0]!.thread.id);
      Object.defineProperty(host.rpc, "tasks.search", { value: searchRpc });
      return host;
    },
  });

  await act(async () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click(),
  );
  const input = document.querySelector<HTMLInputElement>("#sidebar-search")!;
  await typeInto(input, "deductible");

  const emptyText = () =>
    document.querySelector(".side-results .sidebar__empty")?.textContent ?? "";

  // During debounce and while waiting on Home, Search says it is still looking.
  expect(emptyText()).toBe("Searching messages for “deductible”…");
  await vi.waitFor(() => expect(searchRpc).toHaveBeenCalledTimes(1));
  expect(emptyText()).toBe("Searching messages for “deductible”…");

  await act(async () => {
    resolveSearch({
      ok: true,
      data: {
        matches: [
          {
            threadId: targetThreadId,
            messageId: createId("message"),
            title: "Health insurance",
            excerpt: "Your deductible for 2026 is $1,500.",
          },
        ],
      },
    });
  });
  expect(document.querySelector(".side-results")?.textContent).toContain(
    "Your deductible for 2026 is $1,500.",
  );

  // Confirming zero matches shows the calm empty message.
  await typeInto(input, "unmatchedword");
  expect(emptyText()).toBe("Searching messages for “unmatchedword”…");
  await vi.waitFor(() => expect(searchRpc).toHaveBeenCalledTimes(2));
  await act(async () => {
    resolveSearch({ ok: true, data: { matches: [] } });
  });
  expect(emptyText()).toMatch(/Nothing (in your tabs or loaded tasks )?matches “unmatchedword”\./);

  // A failed search says messages could not be searched instead of claiming nothing matches.
  await typeInto(input, "offlineword");
  await vi.waitFor(() => expect(searchRpc).toHaveBeenCalledTimes(3));
  await act(async () => {
    rejectSearch(new Error("offline"));
  });
  expect(emptyText()).toBe(
    "Nothing in your tabs or loaded tasks matches “offlineword”. Couldn’t search messages.",
  );
});
