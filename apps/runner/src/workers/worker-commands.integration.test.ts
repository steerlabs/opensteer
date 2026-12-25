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

const supported =
  process.platform === "linux" &&
  existsSync("/sys/fs/cgroup/cgroup.controllers") &&
  spawnSync("sudo", ["-n", "test", "-w", "/sys/fs/cgroup"]).status === 0;

// These wait out real cleanup deadlines over a real SSH server, past a unit test's limit.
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
    // Below the ports Linux gives to outgoing connections, from 32768 up: the other tests' many
    // database connections hold some of those, and sshd then ends without a word.
    const port = 20000 + Math.floor(Math.random() * 10000);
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
      // The daemon forks and loads its keys first; a busy runner takes longer than the default second.
      await vi.waitFor(() => expect(existsSync(pid)).toBe(true), { timeout: 10_000 });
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
        await vi.waitFor(() => expect(existsSync(join(root, "alive"))).toBe(true), {
          timeout: 10_000,
        });
        const { memoryBytes } = control;
        const memory = new GroupMemory();
        control.track(token, undefined, memory);
        // With many processors the kernel adds up a small group's memory only every two seconds.
        await vi.waitFor(
          async () => {
            expect(await memoryBytes()).toBeGreaterThan(0);
            expect(memory.peak?.anon).toBeGreaterThan(0);
          },
          { timeout: 10_000 },
        );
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
            // The kernel adds up each group's memory in its own time, the last one seconds later.
            for (const run of live) expect(run.memory.peak?.anon ?? 0).toBeGreaterThan(12 * MiB);
          },
          { timeout: 10_000 },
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
);
