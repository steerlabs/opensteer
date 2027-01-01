// @vitest-environment happy-dom
import { sameStableHostSnapshot, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient, mockAgentWorkAgents } from "@opensteer/client/mock";
import { useHostSelector } from "@opensteer/client/react";
import { createId } from "@opensteer/core";
import type { FileSearchAnswer, HarnessCommand } from "@opensteer/protocol";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { Composer } from "./composer.js";
import {
  composerField,
  composerText,
  mod,
  pressKey,
  typeInto,
} from "./composer-editor.test-support.js";
import { personalReferenceCandidates } from "./composer-reference-picker.js";
import { loadTheRest } from "./later.js";
import { useComposerContext } from "./workspace/composer-context.js";

// What these tests are about comes after the first download.
beforeAll(loadTheRest);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let node: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

const claude: HarnessCommand[] = [
  { kind: "command", name: "compact", argumentHint: "[instructions]", description: "Free up room" },
  { kind: "command", name: "context", description: "Show what fills the window" },
  { kind: "skill", name: "review", description: "Review a pull request" },
];
const draw = (props: Partial<ComponentProps<typeof Composer>>) =>
  act(() => root.render(<Composer onSend={async () => {}} placeholder="Reply…" {...props} />));
const options = () => [...node.querySelectorAll<HTMLElement>('[role="option"]')];
const key = (name: string) =>
  act(() => {
    composerField(node).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: name }),
    );
  });

it("lists the engine's commands for a slash that opens the message, and writes the picked one", async () => {
  const send = vi.fn(async (_body: string) => {});
  draw({ commands: claude, onSend: send });
  const field = composerField(node);
  typeInto(field, "/");
  expect(node.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Commands");
  expect(options().map((option) => option.textContent)).toEqual([
    "/compact [instructions] Free up room",
    "/context Show what fills the window",
    "/review Review a pull request Skill",
  ]);
  // The keyboard alone moves through it, and the field names the row it is on.
  expect(field.getAttribute("aria-activedescendant")).toBe(options()[0]!.id);
  key("ArrowDown");
  expect(field.getAttribute("aria-activedescendant")).toBe(options()[1]!.id);
  expect(options()[1]!.getAttribute("aria-selected")).toBe("true");
  // Typing starts again from the best match.
  typeInto(field, "co");
  expect(options().map((option) => option.getAttribute("aria-selected"))).toEqual([
    "true",
    "false",
  ]);
  key("Enter");
  expect(send).not.toHaveBeenCalled();
  expect(composerText(field)).toBe("/compact ");
  expect(options()).toEqual([]);
  typeInto(field, "keep the plan");
  await act(async () => key("Enter"));
  await act(async () => vi.runAllTimersAsync());
  expect(send.mock.calls[0]?.[0]).toBe("/compact keep the plan");
});

it("offers nothing for a slash inside the words, in a path, or on an engine without commands", () => {
  draw({ commands: claude });
  const field = composerField(node);
  typeInto(field, "see /");
  expect(options()).toEqual([]);
  draw({ commands: undefined });
  act(() => root.unmount());
  root = createRoot(node);
  draw({ commands: [] });
  typeInto(composerField(node), "/c");
  expect(options()).toEqual([]);
  expect(node.querySelector('[role="listbox"]')).toBeNull();
});

it("follows the chosen engine while the list is open", () => {
  draw({ commands: claude });
  typeInto(composerField(node), "/");
  expect(options()).toHaveLength(3);
  draw({ commands: [{ kind: "command", name: "compact" }] });
  expect(options().map((option) => option.textContent?.trim())).toEqual(["/compact"]);
});

function recentTasks() {
  const client = new MockHostClient({ latencyMs: 0 });
  onTestFinished(() => client.dispose());
  const send = vi.fn(async (_body: string) => {});
  function Reply() {
    // Use the shell's update filter so a client change has to reach the open picker.
    useHostSelector(client, (snapshot) => snapshot, sameStableHostSnapshot);
    return (
      <Composer
        onSend={send}
        placeholder="Reply…"
        references={(query) => personalReferenceCandidates(client, query)}
      />
    );
  }
  act(() => root.render(<Reply />));
  const start = (title: string) =>
    act(() => {
      vi.advanceTimersByTime(1);
      return client.mockStartedTask(mockAgentWorkAgents.working, title);
    });
  const rename = async (id: string, title: string) => {
    await act(async () => {
      const changed = client.renameThread(id, title);
      await vi.advanceTimersByTimeAsync(1);
      await changed;
    });
  };
  return { field: composerField(node), start, rename, send };
}

it.each(["Enter", "Tab"])(
  "writes the chosen task with %s after another task starts",
  async (accept) => {
    const { field, start, rename, send } = recentTasks();
    const chosen = await start("Ferry times");
    await start("Ferry prices");
    typeInto(field, "Check @ferry");
    key("ArrowDown");
    expect(node.querySelector('[aria-selected="true"]')?.textContent).toBe("Ferry times");
    await start("Ferry tickets");
    expect(options().map((option) => option.textContent)).toEqual([
      "Ferry tickets",
      "Ferry prices",
      "Ferry times",
    ]);
    await rename(chosen, "Ferry timetable");
    expect.soft(field.getAttribute("aria-activedescendant")).toBe(options()[2]!.id);
    await act(async () => key(accept));
    expect(send).not.toHaveBeenCalled();
    expect.soft(composerText(field)).toBe(`Check [Ferry timetable](opensteer:${chosen}) `);
    await act(async () => pressKey(field, "z", mod));
    expect(composerText(field)).toBe("Check @ferry");
  },
);

it("keeps the chosen task at the end of a full list when another task starts", async () => {
  const { field, start } = recentTasks();
  const chosen = await start("Ferry times");
  for (let i = 1; i <= 5; i++) await start(`Ferry ${i}`);
  typeInto(field, "Check @ferry");
  key("ArrowUp");
  expect(options()[5]?.textContent).toBe("Ferry times");
  await start("Ferry tickets");
  expect(options()).toHaveLength(6);
  expect.soft(options()[5]?.textContent).toBe("Ferry times");
  await act(async () => key("Tab"));
  expect(composerText(field)).toBe(`Check [Ferry times](opensteer:${chosen}) `);
});

it.each(["Enter", "Tab"])(
  "consumes %s once when the default task disappears before any arrow key",
  async (accept) => {
    const { field, start, rename, send } = recentTasks();
    const task = await start("Ferry times");
    typeInto(field, "Check @ferry");
    expect(node.querySelector('[aria-selected="true"]')?.textContent).toBe("Ferry times");
    await rename(task, "Boat times");
    expect(options()).toHaveLength(0);
    const event = await act(async () => pressKey(field, accept));
    expect.soft(event.defaultPrevented).toBe(true);
    expect.soft(send).not.toHaveBeenCalled();
    expect(composerText(field)).toBe("Check @ferry");
    await act(async () => key("Enter"));
    expect(send.mock.calls.map(([body]) => body)).toEqual(["Check @ferry"]);
  },
);

it("sends a new unmatched query even when its prefix had a default task", async () => {
  const { field, start, send } = recentTasks();
  await start("Ferry times");
  typeInto(field, "Check @ferry");
  expect(options()).toHaveLength(1);
  typeInto(field, "team");
  expect(options()).toHaveLength(0);
  await act(async () => key("Enter"));
  expect(send.mock.calls.map(([body]) => body)).toEqual(["Check @ferryteam"]);
});

it.each(["Ferry prices", "Ticket prices"])(
  "leaves the draft alone if a rename removes the chosen task beside %s",
  async (other) => {
    const { field, start, rename, send } = recentTasks();
    const chosen = await start("Ferry times");
    await start(other);
    typeInto(field, "Check @ferry");
    key("ArrowUp");
    expect(options().at(-1)?.textContent).toBe("Ferry times");
    await rename(chosen, "Boat times");
    expect(options().map((option) => option.textContent)).not.toContain("Ferry times");
    await act(async () => key("Enter"));
    expect.soft(send).not.toHaveBeenCalled();
    expect(composerText(field)).toBe("Check @ferry");
    expect(options()).toHaveLength(0);
  },
);

it.each(["Enter", "Tab"])(
  "uses the latest task title on %s even when no loaded thread changed",
  async (accept) => {
    const client = new MockHostClient({ latencyMs: 0 });
    onTestFinished(() => client.dispose());
    const base = client.getSnapshot();
    const task = base.threads.find((thread) => thread.purpose === "task")!;
    const chosen = createId("thread");
    const snapshot = vi.spyOn(client, "getSnapshot");
    const publish = (title: string) => {
      const thread = { ...task, id: chosen, title, status: "running" as const, doneAt: null };
      const next = { ...base, activeTasks: [{ thread, lastReply: null, failure: null }] };
      expect(sameStableHostSnapshot(base, next)).toBe(true);
      snapshot.mockReturnValue(next);
      // Notify the mock's subscribers with the new directory, leaving loaded threads alone.
      act(() => client.setEnvironmentConnected(base.environments[0]!.id, true));
    };
    publish("Ferry times");
    const send = vi.fn(async (_body: string) => {});
    function Reply() {
      const context = useComposerContext({ auto: false, draftKey: null, hostClient: client });
      return (
        <Composer
          placeContext={{ context, hostClient: client }}
          onSend={send}
          placeholder="Reply…"
          references={(query) => personalReferenceCandidates(client, query)}
        />
      );
    }
    act(() => root.render(<Reply />));
    const field = composerField(node);
    typeInto(field, "Check @ferry");
    key("ArrowDown");
    expect(options()[0]?.textContent).toBe("Ferry times");
    publish("Ferry timetable");
    expect.soft(options()[0]?.textContent).toBe("Ferry timetable");
    await act(async () => key(accept));
    expect(send).not.toHaveBeenCalled();
    const body = `Check [Ferry timetable](opensteer:${chosen})`;
    expect.soft(composerText(field)).toBe(`${body} `);
    await act(async () => key("Enter"));
    expect(send.mock.calls.map(([text]) => text)).toEqual([body]);
  },
);

it("checks the chosen link again when only a lookup is available and the task vanishes", async () => {
  const send = vi.fn(async () => {});
  const id = createId("thread");
  const lookup = vi.fn(() => [
    { key: id, label: "Ferry times", markdown: `[Ferry times](opensteer:${id})` },
  ]);
  draw({ references: lookup, onSend: send });
  const field = composerField(node);
  typeInto(field, "Check @ferry");
  key("ArrowDown");
  lookup.mockReturnValue([]);
  await act(async () => key("Enter"));
  expect(send).not.toHaveBeenCalled();
  expect(composerText(field)).toBe("Check @ferry");
});

const files = (answer: (query: string) => FileSearchAnswer | Error) => {
  const searchFiles = vi.fn(async (_place: unknown, query: string) => {
    const result = answer(query);
    if (result instanceof Error) throw result;
    return result;
  });
  const home = { getSnapshot: () => ({}) as HostSnapshot, subscribe: () => () => undefined };
  return { client: { ...home, searchFiles }, computer: "Studio Mac", place: { threadId: "thr_1" } };
};
const settle = () => act(async () => vi.advanceTimersByTimeAsync(150));

it("finds files of the task's folder after an at sign, below what it already offers", async () => {
  const found = files((query) => ({
    status: "ok",
    entries:
      query === "comp"
        ? [
            { kind: "directory", path: "src/components" },
            { kind: "file", path: "src/composer.tsx" },
          ]
        : [{ kind: "file", path: "README.md" }],
    incomplete: false,
  }));
  draw({
    files: found,
    references: () => [
      {
        key: "t",
        label: "Compare plans",
        markdown: "[Compare plans](opensteer:thr_00000000-0000-4000-8000-000000000001)",
      },
    ],
  });
  const field = composerField(node);
  typeInto(field, "Fix @");
  expect(node.querySelector('[role="status"]')?.textContent).toBe("Searching files…");
  await settle();
  typeInto(field, "comp");
  // The last answer stays until the next one is here.
  expect(options().map((option) => option.textContent)).toEqual(["Compare plans", "README.md "]);
  await settle();
  // One question for a word typed without a pause.
  expect(found.client.searchFiles.mock.calls.map(([, query]) => query)).toEqual(["", "comp"]);
  expect(options().map((option) => option.textContent)).toEqual([
    "Compare plans",
    "components src",
    "composer.tsx src",
  ]);
  key("ArrowUp");
  key("Enter");
  expect(composerText(field)).toBe("Fix [composer.tsx](./src/composer.tsx) ");
});

it.each([
  [{ status: "asleep" } as const, "Studio Mac is asleep, so its files can’t be searched."],
  [{ status: "offline" } as const, "Studio Mac is offline, so its files can’t be searched."],
  [{ status: "update-required" } as const, "Update Opensteer on Studio Mac to mention its files."],
  [new Error("lost"), "Its files couldn’t be searched."],
])("says why a folder cannot be searched, and still sends what was typed", async (answer, line) => {
  const send = vi.fn(async () => {});
  draw({ files: files(() => answer), onSend: send });
  typeInto(composerField(node), "@notes");
  await settle();
  expect(node.querySelector('[role="status"]')?.textContent).toBe(line);
  await act(async () => key("Enter"));
  await act(async () => vi.runAllTimersAsync());
  expect(send).toHaveBeenCalledOnce();
});
