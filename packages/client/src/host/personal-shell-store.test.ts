import { idleTaskWork } from "@opensteer/core";
import { expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { PersonalShellStore } from "./personal-shell-store.js";

it("applies work in feed order independently of the row revision and replaces it at a snapshot", () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const snapshot = client.scopedShell("3");
  client.dispose();
  const task = snapshot.tasks[0]!;
  const frame = { subscriptionId: "shell", generation: 1, scope: { kind: "shell" } } as const;
  const store = new PersonalShellStore();
  store.begin(1, false);
  const install = (tasks: typeof snapshot.tasks, throughSequence: string) =>
    store.apply({
      ...frame,
      type: "host.snapshot",
      throughSequence,
      snapshot: { ...snapshot, tasks },
    });
  const change = (value: typeof task, fromSequence: string, throughSequence: string) =>
    store.apply({
      ...frame,
      type: "host.changes",
      fromSequence,
      throughSequence,
      changes: [
        {
          entityKind: "task",
          entityId: task.id,
          operation: "upsert",
          ordinal: 0,
          sequence: throughSequence,
          value,
        },
      ],
    });
  const working = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, working: 2 } };
  expect(install([task], "3")).toBe(true);
  expect(change({ ...task, work: working }, "3", "4")).toBe(true);
  expect(store.getSnapshot().taskChanges).toEqual([{ ...task, work: working }]);
  expect(store.checkpoint()?.tasks[0]?.work).toEqual(working);
  expect(change({ ...task, title: "Old title", revision: "2" }, "4", "5")).toBe(true);
  const held = store.getSnapshot().tasks.get(task.id)!;
  expect(held).toMatchObject({ revision: task.revision, title: task.title });
  expect(held.work).toBeUndefined();
  expect(store.taskSequence(held)).toBe("5");
  expect(change({ ...task, work: working }, "5", "6")).toBe(true);
  expect(store.getSnapshot().tasks.get(task.id)?.work).toEqual(working);
  expect(install([{ ...task, work: working }], "7")).toBe(true);
  expect(store.getSnapshot().tasks.get(task.id)?.work).toEqual(working);
  expect(install([task], "8")).toBe(true);
  expect(store.getSnapshot().tasks.get(task.id)?.work).toBeUndefined();
  expect(install([], "9")).toBe(true);
  expect(store.checkpoint()?.tasks).toEqual([]);
});
