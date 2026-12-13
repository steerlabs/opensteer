import { expect, it } from "vitest";
import { AttachmentNameSchema, createId, type PlaceContentPart } from "@opensteer/core";
import type { TaskRow } from "../host/task-list.js";
import { pointImageName, pointPixels, pointPlaces, pointTasks } from "./point.js";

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
  expect(
    pointTasks({
      working: [{ ...task, originConnectionId: "agent" }, task],
      ready: [
        { ...task, canBeDone: false },
        { ...task, done: true },
      ],
    }),
  ).toEqual([task]);
});

it("turns a display label into a bounded, single-line attachment name", () => {
  expect(pointImageName("/Notes\n \\ App", "jpg")).toBe("Notes App selection.jpg");
  expect(AttachmentNameSchema.safeParse(pointImageName("📘".repeat(200), "png")).success).toBe(
    true,
  );
});
