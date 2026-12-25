import { fileURLToPath } from "node:url";
import { workerControl } from "./worker-control.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cleanGroup, enterGroup } from "./worker-commands.js";

it.skipIf(!existsSync("/usr/bin/python3"))(
  "checks rootful Docker as a non-member and never reuses on a failed listing",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "worker-docker-"));
    let control: ReturnType<typeof workerControl> | undefined;
    try {
      await mkdir(join(root, "opensteer"));
      await writeFile(join(root, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      await writeFile(
        join(root, "sudo"),
        '#!/bin/sh\n[ "$*" = "-n docker ps -q" ] || exit 1\nif test -e "$PCC_PRIVATE_DIR/cold"; then sleep 1.3; fi\ncat "$PCC_PRIVATE_DIR/list"\n',
        { mode: 0o700 },
      );
      const listing = join(root, "list");
      control = workerControl("/bin/sh", "", (command) => [
        "-c",
        'export PCC_PRIVATE_DIR="$1" PATH="$1:/usr/bin:/bin"\n' +
          command.replace('Path("/proc")', 'Path(os.environ["PCC_PRIVATE_DIR"])'),
        "sh",
        root,
      ]);
      await control.ready;
      await writeFile(listing, "");
      // Docker is socket-activated. Its first listing can take over a second.
      await writeFile(join(root, "cold"), "");
      expect(await control.idle()).toBe(true);
      await rm(join(root, "cold"));
      expect(await control.idle()).toBe(true);
      // A finished run's files can still be going away.
      const file = join(root, "opensteer", "busy");
      await writeFile(file, "");
      const removal = spawn("/bin/sh", ["-c", 'sleep 0.75; rm "$1"', "sh", file]);
      expect(await control.idle()).toBe(true);
      expect(existsSync(file)).toBe(false);
      removal.kill();
      // PCC health checks leave short-lived zombies between reaps.
      await mkdir(join(root, "123"));
      await writeFile(join(root, "123", "stat"), "123 (child) Z" + " 0".repeat(19));
      expect(await control.idle()).toBe(true);
      await writeFile(listing, "running\n");
      expect(await control.idle()).toBe(false);
      await rm(listing);
      expect(await control.idle()).toBe(false);
    } finally {
      control?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

const supported =
  process.platform === "linux" &&
  existsSync("/sys/fs/cgroup/cgroup.controllers") &&
  spawnSync("sudo", ["-n", "test", "-w", "/sys/fs/cgroup"]).status === 0;

it.skipIf(!supported)(
  "allows TERM handling, then empties a real cgroup including a detached child",
  async () => {
    const token = randomUUID();
    const group = "/sys/fs/cgroup/opensteer-" + token;
    const root = await mkdtemp(join(tmpdir(), "worker-group-"));
    const options = { cwd: root, env: { ...process.env, PCC_PRIVATE_DIR: root } };
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        `${enterGroup(token)}
trap 'echo term > stopped; exit' TERM
setsid sh -c 'trap "" TERM; echo $$ > detached; exec sleep 60' &
wait`,
      ],
      options,
    );
    try {
      // The shell makes the file before it writes the number into it.
      const detached = await vi.waitFor(async () => {
        const pid = (await readFile(join(root, "detached"), "utf8")).trim();
        expect(pid).toMatch(/^\d+$/u);
        return pid;
      });
      expect((await readFile("/proc/" + detached + "/oom_score_adj", "utf8")).trim()).toBe(
        (await readFile("/proc/self/oom_score_adj", "utf8")).trim(),
      );
      expect((await readFile(join(group, "cgroup.procs"), "utf8")).split("\n")).toContain(detached);
      const start = Date.now();
      const receipt = execFileSync("/bin/sh", ["-c", cleanGroup(token, 500)], {
        ...options,
        encoding: "utf8",
        timeout: 8000,
      });
      expect(receipt.split("\n")[0]).toMatch(/^empty 0 [1-9][0-9]*$/u);
      expect(Date.now() - start).toBeGreaterThanOrEqual(500);
      expect(await readFile(join(root, "stopped"), "utf8")).toBe("term\n");
      expect(existsSync(group)).toBe(false);
    } finally {
      if (existsSync(group)) execFileSync("/bin/sh", ["-c", cleanGroup(token, 0)], options);
      child.kill();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(!supported)(
  "enables memory events in a real delegated group after moving the Runner into a leaf",
  () => {
    const root = "/sys/fs/cgroup/opensteer-test-" + randomUUID();
    const modulePath = fileURLToPath(new URL("../runtime/execution-cgroup.ts", import.meta.url));
    const code = `
 import {enableExecutionMemory,serviceMemory} from ${JSON.stringify(modulePath)};
 import {readFileSync,writeFileSync,mkdirSync} from "node:fs";
 const root=${JSON.stringify(root)};
 mkdirSync(root);
 writeFileSync(root+"/cgroup.procs",String(process.pid));
 writeFileSync(root+"/memory.max","1073741824");
 const memory=serviceMemory(root);
 if(!enableExecutionMemory(root)) throw new Error("Unable to delegate memory");
 if(readFileSync(root+"/cgroup.procs","utf8").trim()) throw new Error("Parent occupied");
 if(readFileSync(root+"/runner/cgroup.procs","utf8").trim()!==String(process.pid)) throw new Error("Missing Runner");
 mkdirSync(root+"/run");
 const limit=memory.constrainedMemory();
 if(limit!==1073741824 || memory.availableMemory()>limit) throw new Error("Lost parent limit");
 const retained=Buffer.alloc(32*1024**2,1);
 if(memory.availableMemory()>limit-retained.length/2) throw new Error("Lost parent usage");
 console.log(readFileSync(root+"/run/memory.events","utf8"));
 `;
    try {
      expect(
        execFileSync("sudo", ["-n", process.execPath, "--input-type=module", "-e", code], {
          encoding: "utf8",
        }),
      ).toContain("oom_kill 0");
    } finally {
      for (const dir of [root + "/run", root + "/runner", root])
        if (existsSync(dir)) execFileSync("sudo", ["-n", "rmdir", dir]);
    }
  },
);
