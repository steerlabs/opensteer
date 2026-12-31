// @vitest-environment happy-dom
import type { HostSnapshot } from "@opensteer/client/host";
import type { FileSearchAnswer, HarnessCommand } from "@opensteer/protocol";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Composer } from "./composer.js";
import { composerField, composerText, typeInto } from "./composer-editor.test-support.js";
import { loadTheRest } from "./later.js";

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
