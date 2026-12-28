import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { restartEnds } from "./linux-size.js";

const workspace: LinuxWorkspace = {
  state: "running",
  revision: 1,
  alwaysOn: false,
  keys: [],
  workerLimit: 0,
  activeWorkers: 0,
};

it("names all that a restart ends, and says so where there can be more", () => {
  const tasks = [
    { title: "Flights", working: true, programs: [] },
    { title: " ", working: false, programs: ["node server.js in ~/site, port 3000", "tmux"] },
  ];
  expect(restartEnds(tasks, workspace)).toEqual([
    "Flights (goes on by itself afterwards)",
    "Untitled task: node server.js in ~/site, port 3000; tmux",
  ]);
  const unseen = "Possibly programs we can’t see";
  // With a task at work the computer reports nothing else, so nobody knows.
  expect(restartEnds(tasks, { ...workspace, idleBlocker: "opensteer" }).at(-1)).toBe(unseen);
  expect(restartEnds([], { ...workspace, idleBlocker: "ssh" })).toEqual([
    "An open terminal",
    unseen,
  ]);
  expect(
    restartEnds([], { ...workspace, idleBlocker: "program", idleProgram: "postgres" }),
  ).toEqual(["postgres", unseen]);
  // As Linux names it: 15 letters.
  expect(
    restartEnds(tasks.slice(1), {
      ...workspace,
      idleBlocker: "program",
      idleProgram: "opensteer-proce",
    }),
  ).toEqual(["Untitled task: node server.js in ~/site, port 3000; tmux", unseen]);
  // Seen from another Opensteer, or from one too old to say.
  expect(restartEnds(undefined, workspace)).toEqual([unseen]);
  expect(restartEnds([], workspace)).toEqual([]);
  const many = Array.from({ length: 14 }, (_, i) => ({
    title: `Task ${i}`,
    working: false,
    programs: ["a", "b", "c", "d", "e", "f"],
  }));
  const lines = restartEnds(many, { ...workspace, activeWorkers: 2 });
  expect(lines[0]).toBe("Task 0: a; b; c; d and 2 more");
  expect(lines.slice(12)).toEqual(["2 more tasks", "What runs on extra computers now"]);
});
