import { expect, it } from "vitest";
import { AttachmentNameSchema, createId, type PlaceContentPart } from "@opensteer/core";
import type { TaskRow } from "../host/task-list.js";
import { pointBody, pointImageName, pointPixels, pointPlaces, pointTasks } from "./point.js";

it("keeps two independent images but names the same source once", () => {
  const place: PlaceContentPart = {
    type: "phone",
    machineId: createId("device"),
    name: "My phone",
    display: "main",
  };
  const picks = ["a", "b"].map((id) => ({ id, label: "Phone", image: id, place }));
  expect(pointPlaces(picks)).toEqual([place]);
  expect(picks.map((pick) => pick.image)).toEqual(["a", "b"]);
});

it("clips to the actual drawn pixels and rounds inward on both axes", () => {
  const area = { x: 50, y: 20, width: 100, height: 150 };
  const pixels = { width: 200, height: 300 };
  expect(pointPixels({ x: 91.4, y: 300 }, { x: -4, y: 24.2 }, area, pixels)).toEqual({
    x: 0,
    y: 9,
    width: 82,
    height: 291,
  });
  expect(pointPixels({ x: 15, y: 0 }, { x: 23, y: 16 }, area, pixels)).toBeNull();
  expect(pointPixels({ x: 70, y: 30 }, { x: 70, y: 30 }, area, pixels)).toBeNull();
});

it("does not expose a connected task, helper or completed task as a personal destination", () => {
  const task = { canBeDone: true, threadId: "my-task", done: false } as TaskRow;
  const chat = { ...task, threadId: "ada" };
  expect(
    pointTasks({
      chats: [chat, { ...chat, originConnectionId: "agent" }],
      open: [
        { ...task, originConnectionId: "agent" },
        task,
        { ...task, canBeDone: false },
        { ...task, done: true },
      ],
    }),
  ).toEqual([chat, task]);
});

it("turns a display label into a bounded, single-line attachment name", () => {
  expect(pointImageName("/Notes\n \\ App", "jpg")).toBe("Notes App selection.jpg");
  expect(AttachmentNameSchema.safeParse(pointImageName("📘".repeat(200), "png")).success).toBe(
    true,
  );
});

it("formats selected text quotes as attributed Markdown blockquotes and trims within max length", () => {
  const picks = [
    { id: "q1", label: "Notes", text: "Line one\n\nLine two" },
    { id: "img1", label: "Chrome", image: "blob" },
  ];
  expect(pointBody(picks, "Explain this", 500)).toEqual({
    body: "> Line one\n>\n> Line two\n> — Notes\n\nExplain this",
    trimmedIds: new Set(),
    exceedsMaxLength: false,
  });
  expect(pointBody([{ id: "q4", label: " ", text: "Unnamed" }], "Why?", 500).body).toBe(
    "> Unnamed\n\nWhy?",
  );
  const tight = pointBody([{ id: "q2", label: "Docs", text: "A".repeat(100) }], "Why?", 40);
  expect(tight.body.length).toBeLessThanOrEqual(40);
  expect(tight.body.endsWith("\n\nWhy?")).toBe(true);
  expect(tight.trimmedIds.has("q2")).toBe(true);
  expect(tight.exceedsMaxLength).toBe(false);

  // A question that already fills maxLength is never silently clipped; overflow is reported instead.
  const fullQuestion = "Q".repeat(40);
  const overflow = pointBody([{ id: "q3", label: "Docs", text: "Quote" }], fullQuestion, 40);
  expect(overflow.exceedsMaxLength).toBe(true);
  expect(overflow.body.endsWith(fullQuestion)).toBe(true);
});
