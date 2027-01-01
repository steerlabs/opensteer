import { spawnSupervised } from "@opensteer/harness";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer } from "node:net";
import { expect, it, vi } from "vitest";
import { connectTaskPreview, linuxPeerPid } from "./task-preview.js";
import { ExecutionContainment, executionScopeVariable } from "../runtime/execution-containment.js";

it("requires this task's live containment proof, even for same-user processes", async () => {
  const row = (pid: number, ppid: number, scope: string | null = null) => ({
    identity: String(pid),
    pid,
    ppid,
    scope,
  });
  const c: ExecutionContainment = new ExecutionContainment({
    bootId: "test",
    dataDirectory: "fixture",
    selfPid: 10,
    supervisedProcesses: () => [
      { pid: 20, environment: { [executionScopeVariable]: c.scope("mine") } },
      { pid: 30, environment: { [executionScopeVariable]: c.scope("theirs") } },
      { pid: 40, environment: {} },
      { pid: 50, environment: { [executionScopeVariable]: c.scope("engine-shared") } },
    ],
    listProcesses: async () => [
      row(20, 10),
      row(21, 20, c.scope("mine")),
      row(22, 21),
      row(30, 10),
      row(31, 30, c.scope("theirs")),
      row(40, 10),
      row(41, 40),
      row(42, 1),
      row(43, 1),
      row(44, 1),
      row(45, 1),
      row(46, 1),
      row(47, 1),
      row(50, 10),
      row(51, 50, c.scope("engine-shared")),
      row(52, 51, c.scope("mine")),
      row(53, 51, c.scope("theirs")),
      row(54, 1, c.scope("mine")),
      { ...row(55, 21), unreadable: true },
    ],
  });
  const belongs = (pid: number) => c.ownsListener("mine", pid, new Set(["engine-shared"]));
  for (const [pid, label] of [
    [10, "Runner"],
    [20, "supervisor"],
    [31, "another task"],
    [41, "managed plugin"],
    [42, "Home on a dynamic port"],
    [43, "connector"],
    [44, "relay"],
    [45, "database"],
    [46, "Docker proxy"],
    [47, "user service"],
    [51, "shared engine"],
    [53, "another shared command"],
    [54, "orphan with only a marker"],
    [55, "unreadable"],
    [60, "missing"],
  ] as const)
    expect(await belongs(pid), label).toBe(false);
  expect(await belongs(22)).toBe(true);
  expect(await belongs(52)).toBe(true);
});

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "attaches through a real supervised task and gives another task the closed-port answer",
  async () => {
    const containment = new ExecutionContainment({ bootId: "preview", dataDirectory: tmpdir() });
    const launch = containment.wrap(
      "mine",
      (input) => input,
    )({
      executable: process.execPath,
      cwd: tmpdir(),
      environment: { PATH: process.env.PATH ?? "" },
      args: [
        "-e",
        `
        const server=require("node:net").createServer(socket=>socket.on("data",data=>socket.end(data)));
        server.listen(0,"127.0.0.1",()=>console.log(server.address().port))
      `,
      ],
    });
    const child = spawnSupervised(launch);
    const runner = createServer((s) => s.on("error", () => {}).resume());
    try {
      const port = Number((await child.stdout[Symbol.asyncIterator]().next()).value);
      runner.listen(0, "127.0.0.1");
      await once(runner, "listening");
      const address = runner.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      const connect = (port: number, owned = true) =>
        connectTaskPreview(
          port,
          (pid) => containment.ownsListener(owned ? "mine" : "theirs", pid, new Set()),
          AbortSignal.timeout(5000),
        );
      await expect(connect(port, false)).rejects.toMatchObject({ name: "PreviewOffline" });

      await expect(connect(address.port)).rejects.toMatchObject({ name: "PreviewOffline" });
      await new Promise<void>((resolve) => runner.close(() => resolve()));
      await expect(connect(address.port)).rejects.toMatchObject({ name: "PreviewOffline" });
      const socket = await connect(port);
      try {
        socket.write("confirmed");
        expect(String((await once(socket, "data"))[0])).toBe("confirmed");
      } finally {
        socket.destroy();
      }
    } finally {
      runner.close();
      await child.terminate();
    }
  },
);

it("recognizes the exact Linux loopback pair including a dual-stack listener", () => {
  const row = (ip: string) => `0 0 ${ip}:5173 ${ip}:43117 users:(("node",pid=123,fd=10))`;
  const pid = (line: string) => linuxPeerPid(line, "127.0.0.1", 5173, 43117);
  expect(pid(row("127.0.0.1"))).toBe(123);
  expect(pid(row("[::ffff:127.0.0.1]"))).toBe(123);
  expect(linuxPeerPid(row("[::1]"), "::1", 5173, 43117)).toBe(123);
  expect(pid(row("127.0.0.2"))).toBeUndefined();
  expect(pid(row("127.0.0.1").replace("43117", "44117"))).toBeUndefined();
  expect(pid(row("127.0.0.1") + "\n" + row("127.0.0.1"))).toBeUndefined();
  expect(pid(row("127.0.0.1").split("users:")[0]!)).toBeUndefined();
});

it.runIf(process.platform === "linux")(
  "waits for a busy dev server to accept the same socket before checking ownership",
  async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
    const server = require("node:net").createServer(s => s.on("error", () => {}));
    server.listen(0,"127.0.0.1",()=>{
      console.log(server.address().port);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,65);
    });
  `,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      const port = Number((await once(child.stdout, "data"))[0]);
      const owns = vi.fn(async (pid: number) => pid === child.pid);
      const socket = await connectTaskPreview(port, owns, AbortSignal.timeout(3000));
      socket.destroy();
      expect(owns).toHaveBeenCalledExactlyOnceWith(child.pid);
    } finally {
      child.kill();
    }
  },
);

it.runIf(process.platform === "linux")(
  "rejects a peer with a different Linux uid before task lookup",
  async () => {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    const owns = vi.fn(async () => true);
    const uid = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    try {
      if (!address || typeof address === "string") throw new Error("Missing port");
      await expect(
        connectTaskPreview(address.port, owns, AbortSignal.timeout(5000)),
      ).rejects.toMatchObject({ name: "PreviewOffline" });
      expect(owns).not.toHaveBeenCalled();
    } finally {
      uid.mockRestore();
      server.close();
    }
  },
);
