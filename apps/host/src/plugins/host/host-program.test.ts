import { expect, test, vi } from "vitest";
import { hostRoute, HostProgram } from "./host-program.js";

// Code mode starts a separate interpreter thread for each program.
vi.setConfig({ testTimeout: 30_000 });

test("routes literal namespaces and rejects mixed batches and programs before running them", () => {
  const host = new Set(["notes", "book-club"]);
  expect(hostRoute(host, { code: 'return await tools["book-club"].find()' })).toBe(true);
  expect(hostRoute(host, { code: "return await tools.old.read()" })).toBe(false);
  expect(hostRoute(host, { code: "return tools.search({})" })).toBe(false);
  expect(() => hostRoute(host, { paths: ["tools.notes.read", "tools.old.read"] })).toThrow(
    /split/iu,
  );
  expect(() => hostRoute(host, { code: "tools.old.read(); tools?.notes.add()" })).toThrow(
    /split/iu,
  );
});

test("the isolated interpreter parks on a tool and resumes Promise.all with its values", async () => {
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<number>();
  const program = new HostProgram(
    "console.log('before'); return await Promise.all([tools.notes.read({}), tools.notes.write({x:1})])",
    ["notes.read", "notes.write"],
    async (name) => {
      if (name === "notes.read") return 1;
      sent.resolve();
      return answer.promise;
    },
  );
  await Promise.race([sent.promise, program.result]);
  program.pause();
  answer.resolve(2);
  program.resume();
  expect(await program.result).toMatchObject({ ok: true, value: [1, 2], logs: ["before"] });
});

test("a busy interpreter cannot stall the Home event loop", async () => {
  const started = Promise.withResolvers<void>();
  const program = new HostProgram(
    "await tools.notes.read({}); while (true) {}",
    ["notes.read"],
    async () => {
      started.resolve();
      return {};
    },
  );
  await Promise.race([started.promise, program.result]);
  // A second independent program needs both a responsive Home and its own worker.
  const other = new HostProgram("return 42", [], async () => ({}));
  expect(await other.result).toMatchObject({ ok: true, value: 42 });
  program.cancel(new Error("Home cancelled the busy worker"));
  await expect(program.result).rejects.toThrow("Home cancelled the busy worker");
});

test("the program has no ambient Home authority and keeps the interpreter's call budget", async () => {
  const denied = new HostProgram("return process.env", [], async () => ({}));
  expect(await denied.result).toMatchObject({ ok: false });
  const program = new HostProgram(
    "for (let i=0; i<101; i++) await tools.notes.read({})",
    ["notes.read"],
    async () => ({}),
  );
  expect(await program.result).toMatchObject({
    ok: false,
    error: { kind: "ToolCallLimitExceeded" },
  });
});

function parked(code: string, timeoutMs: number) {
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<unknown>();
  const program = new HostProgram(
    code,
    ["notes.read", "notes.write"],
    async (name) => {
      if (name === "notes.read") return {};
      sent.resolve();
      return answer.promise;
    },
    timeoutMs,
  );
  // A program that times out before it parks has the same outcome.
  const waiting = Promise.race([
    sent.promise,
    program.result.then(
      () => {},
      () => {},
    ),
  ]);
  return { program, waiting, answer };
}

test("a program parked for a person keeps computing only within its budget", async () => {
  const { program, waiting } = parked(
    "const write = tools.notes.write({}); await tools.notes.read({}); for (;;) {}",
    5_000,
  );
  try {
    await waiting;
    program.pause();
    await expect(program.result).rejects.toThrow("Plugin program timed out.");
  } finally {
    program.cancel();
  }
});

test("a program parked for a person may wait past its budget while it computes nothing", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const { program, waiting, answer } = parked("return await tools.notes.write({})", 1_000);
    await waiting;
    program.pause();
    vi.advanceTimersByTime(60_000);
    answer.resolve({ written: 1 });
    program.resume();
    expect(await program.result).toMatchObject({ ok: true, value: { written: 1 } });
  } finally {
    vi.useRealTimers();
  }
});
