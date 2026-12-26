import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { expect, it } from "vitest";
import { connectTaskPreview, previewOwner } from "./task-preview.js";

it.runIf(!!process.getuid)(
  "allows only the task user's accepted socket, excluding Opensteer services",
  () => {
    const user = process.getuid!();
    const owner = { user, command: "node", pid: 123456789 };
    expect(previewOwner(owner)).toBe(true);
    expect(previewOwner({ ...owner, user: user + 1 })).toBe(false);
    expect(previewOwner({ ...owner, pid: process.pid })).toBe(false);
    for (const command of ["postgres", "Opensteer", "opensteer-runner", "chrome", "sshd"])
      expect(previewOwner({ ...owner, command })).toBe(false);
  },
);

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "connects to a real child listener but refuses the Runner and the Home",
  async () => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
    const server=require("node:net").createServer(socket=>socket.on("data",data=>socket.end(data)));
    server.listen(0,"127.0.0.1",()=>console.log(server.address().port))
  `,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const runner = createServer((s) => s.on("error", () => {}).resume());
    try {
      const port = Number((await once(child.stdout, "data"))[0]);
      runner.listen(0, "127.0.0.1");
      await once(runner, "listening");
      const address = runner.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      const connect = (port: number, home = 443) =>
        connectTaskPreview(port, home, AbortSignal.timeout(5000));
      await expect(connect(port, port)).rejects.toThrow("unavailable");
      await expect(connect(5432)).rejects.toThrow("unavailable");
      await expect(connect(address.port)).rejects.toThrow("unavailable");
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
      child.kill();
    }
  },
);
