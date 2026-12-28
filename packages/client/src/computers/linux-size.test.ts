import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { restartEnds, serviceView } from "./linux-size.js";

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
  expect(restartEnds({ tasks, services: [] }, workspace)).toEqual([
    "Flights (goes on by itself afterwards)",
    "Untitled task: node server.js in ~/site, port 3000; tmux",
  ]);
  const unseen = "Possibly programs we can’t see";
  // With a task at work the computer reports nothing else, so nobody knows.
  expect(
    restartEnds({ tasks, services: [] }, { ...workspace, idleBlocker: "opensteer" }).at(-1),
  ).toBe(unseen);
  expect(restartEnds({ tasks: [], services: [] }, { ...workspace, idleBlocker: "ssh" })).toEqual([
    "An open terminal",
    unseen,
  ]);
  expect(
    restartEnds(
      { tasks: [], services: [] },
      { ...workspace, idleBlocker: "program", idleProgram: "postgres" },
    ),
  ).toEqual(["postgres", unseen]);
  // As Linux names it: 15 letters.
  expect(
    restartEnds(
      { tasks: tasks.slice(1) },
      {
        ...workspace,
        idleBlocker: "program",
        idleProgram: "opensteer-proce",
      },
    ),
  ).toEqual(["Untitled task: node server.js in ~/site, port 3000; tmux", unseen]);
  // Seen from another Opensteer, or from one too old to say.
  expect(restartEnds({}, workspace)).toEqual([unseen]);
  expect(restartEnds({ tasks: [] }, workspace)).toEqual([unseen]);
  expect(restartEnds({ tasks: [], services: [] }, workspace)).toEqual([]);
  const many = Array.from({ length: 14 }, (_, i) => ({
    title: `Task ${i}`,
    working: false,
    programs: ["a", "b", "c", "d", "e", "f"],
  }));
  const lines = restartEnds({ tasks: many, services: [] }, { ...workspace, activeWorkers: 2 });
  expect(lines[0]).toBe("Task 0: a; b; c; d and 2 more");
  expect(lines.slice(12)).toEqual(["2 more tasks", "What runs on extra computers now"]);
});

it("names what tasks set up as services, once, and where each runs", () => {
  const site = {
    name: "site-http.service",
    label: "python3 in ~/site, port 4100",
  };
  const awake = { ...workspace, idleBlocker: "program" as const, idleProgram: "site-http" };
  expect(restartEnds({ tasks: [], services: [site] }, awake)).toEqual([
    "site-http: python3 in ~/site, port 4100",
    "Possibly programs we can’t see",
  ]);
  const machines = [{ name: "Cloud Computer", selfRunnerId: "rnr_a" }];
  const view = (name: string, label: string, runnerId = "rnr_a") =>
    serviceView(
      { environmentId: "env_a", runnerId, name, label, threadId: "thr_a", title: null },
      machines,
    );
  expect(view("run-u12.service", "node in ~/bot")).toEqual({
    title: "node in ~/bot",
    computer: "Cloud Computer",
  });
  // Nothing could be read of it but its name, and its computer is gone from the list.
  expect(view("bot.service", "bot.service", "rnr_b")).toEqual({ title: "bot", computer: null });
});
