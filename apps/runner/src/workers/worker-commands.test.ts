import { fileURLToPath } from "node:url";
import { GroupMemory } from "./group-memory.js";
import { fits } from "./run-memory.js";
import { workerControl } from "./worker-control.js";
import { terminationGraceMs } from "../runtime/termination.js";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  cleanGroup,
  enterGroup,
  cleanupMs,
  workerRunLimit,
  cleanupConcurrency,
} from "./worker-commands.js";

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
      await vi.waitFor(() => expect(existsSync(join(root, "detached"))).toBe(true));
      const detached = (await readFile(join(root, "detached"), "utf8")).trim();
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

it
  .skipIf(!supported || !existsSync("/usr/sbin/sshd"))
  .each(["TERM-ignoring child", "outside process", "staggered burst"])(
  "checks %s over a session-limited SSH master",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "worker-ssh-"));
    const token = randomUUID();
    const group = "/sys/fs/cgroup/opensteer-" + token;
    const key = join(root, "key");
    const pid = join(root, "pid");
    const port = 30000 + Math.floor(Math.random() * 30000);
    const user = userInfo().username;
    const options = { cwd: root, env: { ...process.env, PCC_PRIVATE_DIR: root } };
    let control: ReturnType<typeof workerControl> | undefined;
    try {
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
      await writeFile(
        join(root, "sshd_config"),
        [
          "ListenAddress 127.0.0.1",
          "Port " + port,
          "PidFile " + pid,
          "HostKey " + key,
          "AuthorizedKeysFile " + key + ".pub",
          "StrictModes no", // The private test directory lives under world-writable /tmp.
          "AllowUsers " + user,
          "AuthenticationMethods publickey",
          "SetEnv PCC_PRIVATE_DIR=" + root + " PATH=" + root + ":/usr/bin:/bin",
          "UsePAM yes",
          "MaxSessions " + (cleanupConcurrency + 1),
          "",
        ].join("\n"),
      );
      await writeFile(
        join(root, "docker"),
        "#!/bin/sh\ntest ! -e " + root + "/container || echo running\n",
        { mode: 0o700 },
      );
      // Keep the real SSH fixture on its simulated container list.
      await writeFile(
        join(root, "sudo"),
        '#!/bin/sh\nif [ "$*" = "-n docker ps -q" ]; then exec docker ps -q; fi\nexec /usr/bin/sudo "$@"\n',
        { mode: 0o700 },
      );
      // Socket-activated hosts create this only when their own sshd starts.
      execFileSync("sudo", ["-n", "mkdir", "-p", "/run/sshd"]);
      execFileSync("sudo", ["-n", "/usr/sbin/sshd", "-f", join(root, "sshd_config")]);
      await vi.waitFor(() => expect(existsSync(pid)).toBe(true));
      const known = join(root, "known");
      await writeFile(known, "test " + (await readFile(key + ".pub", "utf8")));
      const args = (command: string, extra: string[]) => [
        "-F",
        "/dev/null",
        "-o",
        "BatchMode=yes",
        "-o",
        "HostKeyAlias=test",
        "-o",
        "UserKnownHostsFile=" + known,
        "-i",
        key,
        "-p",
        String(port),
        ...extra,
        user + "@127.0.0.1",
        extra.includes("-M") ? "echo $$ > " + root + "/monitor; " + command : command,
      ];
      control = workerControl("/usr/bin/ssh", join(root, "socket"), args);
      await control.ready;
      expect(await control.memoryBytes()).toBeGreaterThan(0);
      // Stop accepting connections. Only a channel on the open master can work.
      execFileSync("sudo", ["-n", "kill", (await readFile(pid, "utf8")).trim()]);
      await mkdir(join(root, "opensteer"), { recursive: true });
      if (scenario === "TERM-ignoring child") {
        const child = spawn(
          "/bin/sh",
          ["-c", enterGroup(token) + '\ntrap "" TERM; touch alive; exec sleep 60'],
          options,
        );
        await vi.waitFor(() => expect(existsSync(join(root, "alive"))).toBe(true));
        control.track(token);
        expect(await control.memoryBytes()).toBeGreaterThan(0);
        const start = Date.now();
        const result = await control.clean(token);
        expect(result).toMatchObject({ empty: true, oom: false });
        expect(result.peakBytes).toBeGreaterThan(0);
        expect(result.memory?.peak?.anon).toBeGreaterThan(0);
        expect(result.memory?.availableBefore).toBeGreaterThan(0);
        expect(result.memory?.availableAfter).toBeGreaterThan(0);
        expect(Date.now() - start).toBeGreaterThanOrEqual(terminationGraceMs);
        expect(Date.now() - start).toBeLessThan(cleanupMs);
        expect(existsSync(group)).toBe(false);
        expect(child.signalCode).toBe("SIGKILL");
        const monitor = (await readFile(join(root, "monitor"), "utf8")).trim();
        expect((await readFile("/proc/" + monitor + "/oom_score_adj", "utf8")).trim()).toBe(
          "-1000",
        );
        await writeFile(join(root, "container"), "");
        expect(await control.idle()).toBe(false);
        await rm(join(root, "container"));
        const file = join(root, "opensteer", "busy");
        await writeFile(file, "");
        // Model a slow independent file cleanup on the real worker.
        const removal = spawn("/bin/sh", ["-c", 'sleep 0.75; rm "$1"', "sh", file], options);
        expect(await control.idle()).toBe(true);
        expect(removal.exitCode).toBe(0);
        return;
      }
      if (scenario === "outside process") {
        const outside = spawn("sleep", ["15"], options);
        try {
          expect(await control.idle()).toBe(false);
        } finally {
          outside.kill();
        }
        return;
      }

      // Stagger small starts on real Linux groups, grow them together after
      // dispatch, then stop all eight on a server with only four spare channels.
      const MiB = 1024 ** 2;
      const bytes = 32 * MiB;
      const live: { token: string; memory: GroupMemory; bytes: number }[] = [];
      try {
        for (let i = 0; i < workerRunLimit(); i++) {
          const id = randomUUID();
          const memory = new GroupMemory();
          const command = `${enterGroup(id)}
exec python3 -c '
import time, pathlib
pathlib.Path("${id}").touch()
while not pathlib.Path("grow").exists(): time.sleep(0.02)
buf = bytearray(12 * 1024 * 1024)
time.sleep(60)'`;
          const process = spawn("/bin/sh", ["-c", command], options);
          live.push({ token: id, memory, bytes });
          control.track(id, undefined, memory);
          await vi.waitFor(() => expect(existsSync(join(root, id))).toBe(true), { timeout: 3000 });
          expect(process.exitCode).toBeNull();
          await control.memoryBytes();
        }
        const available = () =>
          1024 * MiB + live.reduce((n, run) => n + bytes - run.memory.exit!.workingBytes, 0);
        expect(fits(available(), live, bytes, true)).toBe(false);
        const before = available();
        await writeFile(join(root, "grow"), "");
        await vi.waitFor(
          async () => {
            await control!.memoryBytes();
            expect(available()).toBeLessThan(before - workerRunLimit() * 8 * MiB);
          },
          { timeout: 4000 },
        );
        expect(fits(available(), live, bytes, true)).toBe(false);
        const results = await Promise.all(live.map((run) => control!.clean(run.token)));
        expect(results.every((r) => r.empty)).toBe(true);
        expect(results.every((r) => (r.memory?.peak?.anon ?? 0) > 12 * MiB)).toBe(true);
        for (const run of live)
          expect(existsSync("/sys/fs/cgroup/opensteer-" + run.token)).toBe(false);
      } finally {
        for (const run of live)
          if (existsSync("/sys/fs/cgroup/opensteer-" + run.token))
            execFileSync("/bin/sh", ["-c", cleanGroup(run.token, 0)], options);
      }
    } finally {
      control?.close();
      if (existsSync(pid)) spawnSync("sudo", ["-n", "kill", (await readFile(pid, "utf8")).trim()]);
      if (existsSync(group)) execFileSync("/bin/sh", ["-c", cleanGroup(token, 0)], options);
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000, // Each scenario waits out real cleanup deadlines that can pass the 5 s default.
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
