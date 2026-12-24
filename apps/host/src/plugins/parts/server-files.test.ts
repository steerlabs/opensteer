import { randomUUID } from "node:crypto";
import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import type { ToolCaller } from "../../agents/tool-caller.js";
import { routeToolFiles, type RunFilePort } from "./server-files.js";
import type { ServerToolResult } from "./server-mcp.js";

const signal = new AbortController().signal;
const taskComputer = createId("runner");
const mac = createId("runner");
const run = {
  runId: createId("run"),
  bindingGeneration: 3,
  runnerId: taskComputer,
} as unknown as NonNullable<ToolCaller["run"]>;
const done = (structuredContent: object): ServerToolResult => ({
  content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  structuredContent: { ...structuredContent },
});

function port(answer: Awaited<ReturnType<RunFilePort["request"]>> | Error, moves = true) {
  const closed: (Error | undefined)[] = [];
  const requests: Parameters<RunFilePort["request"]>[] = [];
  const files: RunFilePort = {
    relay: {
      open: () => ({
        upload: { id: randomUUID(), token: "u".repeat(32) },
        download: { id: randomUUID(), token: "d".repeat(32) },
        close: (failure) => void closed.push(failure),
      }),
    },
    request: async (...input) => {
      requests.push(input);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    runFiles: () => moves,
  };
  return { files, closed, requests };
}
const sides = (result: object) =>
  ({ ok: true, ...result }) as unknown as Awaited<ReturnType<RunFilePort["request"]>>;

it("keeps files on the computer when the task runs where the plugin is", async () => {
  const { files, requests } = port(sides({}));
  const route = routeToolFiles({
    port: files,
    move: "receive",
    arguments: {},
    run,
    runnerId: taskComputer,
    signal,
  })!;
  expect(route.files).toEqual({
    move: "receive",
    run: { runId: run.runId, bindingGeneration: run.bindingGeneration },
  });
  await expect(route.deliver(Promise.resolve(done({ path: "/a" })))).resolves.toEqual(
    done({ path: "/a" }),
  );
  expect(requests).toEqual([]);
});

it("gives each side its own end of a transfer, and the task the path its file arrived at", async () => {
  const sent = port(sides({ paths: [] }));
  const send = routeToolFiles({
    port: sent.files,
    move: "send",
    arguments: { files: ["chart.png", "notes.txt"] },
    run,
    runnerId: mac,
    signal,
  })!;
  expect(send.files).toMatchObject({
    move: "send",
    transfers: [{ token: "d".repeat(32) }, { token: "d".repeat(32) }],
  });
  await expect(send.deliver(Promise.resolve(done({ accepted: true })))).resolves.toEqual(
    done({ accepted: true }),
  );
  expect(sent.requests[0]!.slice(0, 2)).toMatchObject([
    taskComputer,
    {
      type: "host.run-file.send",
      files: [
        { path: "chart.png", transfer: { token: "u".repeat(32) } },
        { path: "notes.txt", transfer: { token: "u".repeat(32) } },
      ],
    },
  ]);

  const received = port(sides({ paths: ["/task/exports/photo.jpg"] }));
  const receive = routeToolFiles({
    port: received.files,
    move: "receive",
    arguments: {},
    run,
    runnerId: mac,
    signal,
  })!;
  expect(receive.files).toMatchObject({ transfers: [{ token: "u".repeat(32) }] });
  await expect(receive.deliver(Promise.resolve(done({ name: "photo.jpg" })))).resolves.toEqual(
    done({ name: "photo.jpg", path: "/task/exports/photo.jpg" }),
  );
});

it("says why a file did not move, and never hides a send that may have happened", async () => {
  const refusedPath = () =>
    routeToolFiles({
      port: port(sides({ ok: false, message: "chart.png is outside this task." })).files,
      move: "send",
      arguments: { files: ["chart.png"] },
      run,
      runnerId: mac,
      signal,
    })!;
  const notSent = Promise.resolve({ content: [{ type: "text", text: "no file" }], isError: true });
  await expect(refusedPath().deliver(notSent as Promise<ServerToolResult>)).resolves.toMatchObject({
    isError: true,
    content: [{ text: "chart.png is outside this task." }],
  });
  await expect(
    refusedPath().deliver(Promise.resolve(done({ accepted: true }))),
  ).resolves.toMatchObject({ structuredContent: { accepted: true } });
  await expect(
    refusedPath().deliver(Promise.reject(new OperationOutcomeUnknown("maybe sent"))),
  ).rejects.toBeInstanceOf(OperationOutcomeUnknown);

  const lost = routeToolFiles({
    port: port(new Error("The task's computer went offline.")).files,
    move: "receive",
    arguments: {},
    run,
    runnerId: mac,
    signal,
  })!;
  await expect(lost.deliver(Promise.resolve(done({ name: "photo.jpg" })))).resolves.toMatchObject({
    isError: true,
    content: [{ text: "The file did not reach this task. Try again." }],
  });
});

it("moves files only for a task whose computer can, and not at all without any", () => {
  const input = { move: "send" as const, arguments: { files: ["a"] }, runnerId: mac, signal };
  expect(() => routeToolFiles({ ...input, port: port(sides({})).files, run: null })).toThrow(
    /only inside a task/,
  );
  expect(() => routeToolFiles({ ...input, port: port(sides({}), false).files, run })).toThrow(
    /can't move/,
  );
  expect(
    routeToolFiles({ ...input, arguments: {}, port: port(sides({})).files, run }),
  ).toBeUndefined();
});
