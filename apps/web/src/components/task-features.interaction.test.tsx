// @vitest-environment happy-dom
import type { FileDiff } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { FileDiffView } from "./file-diff.js";
import { TaskListCard } from "./task-list-card.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});
const draw = (children: ReactNode) => {
  if (!root) {
    const node = document.createElement("div");
    document.body.append(node);
    root = createRoot(node);
  }
  act(() => root!.render(children));
  return document.body;
};

it("keeps the agent's list one card that changes in place", () => {
  const steps = (first: "completed" | "running") => ({
    steps: [
      { status: first, text: "Read the parser" },
      {
        status: first === "completed" ? ("running" as const) : ("pending" as const),
        text: "Fix it",
      },
    ],
  });
  const body = draw(<TaskListCard list={steps("running")} />);
  const bar = body.querySelector<HTMLButtonElement>("button")!;
  expect(bar.textContent).toBe("Read the parser0/2");
  expect(bar.getAttribute("aria-label")).toBe(
    "To-do list. Read the parser. 0 of 2 done. Show the steps",
  );
  expect(body.querySelector("ol")).toBeNull();
  act(() => bar.click());
  draw(<TaskListCard list={steps("completed")} />);
  // Still open, and still the same card.
  expect(body.querySelector("button")).toBe(bar);
  expect([...body.querySelectorAll("li")].map((step) => step.textContent)).toEqual([
    "Done: Read the parser",
    "Under way: Fix it",
  ]);
  expect(body.querySelector('[aria-current="step"]')?.textContent).toBe("Under way: Fix it");
});

it("draws a change by its lines, a huge one a part at a time, and a binary one in words", () => {
  const file: FileDiff = {
    added: 1,
    binary: false,
    change: "changed",
    lines: [
      { kind: "context", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "c" },
    ],
    path: "src/app.ts",
    removed: 1,
  };
  const body = draw(<FileDiffView file={file} />);
  expect(body.querySelector("section")?.getAttribute("aria-label")).toBe("src/app.ts");
  expect(body.querySelector(".file-diff__counts")?.getAttribute("aria-label")).toBe(
    "1 line added, 1 line removed",
  );
  expect(body.querySelector("ins")?.textContent).toBe("c");
  expect(body.querySelector("del")?.textContent).toBe("b");

  const lines = Array.from({ length: 5_000 }, (_, at) => ({
    kind: "added" as const,
    text: `line ${at}`,
  }));
  draw(<FileDiffView file={{ ...file, added: 5_000, lines, removed: 0 }} />);
  expect(body.querySelectorAll("ins")).toHaveLength(200);
  act(() => body.querySelector("button")!.click());
  expect(body.querySelectorAll("ins")).toHaveLength(5_000);

  draw(<FileDiffView file={{ ...file, binary: true, lines: [], path: "logo.png" }} />);
  expect(body.textContent).toContain("Not a text file.");
});
