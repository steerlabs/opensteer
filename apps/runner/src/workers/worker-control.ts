import { spawn, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { GroupMemory, memoryStatKeys } from "./group-memory.js";
import { cleanGroup, cleanupMs, cleanupConcurrency } from "./worker-commands.js";

const execute = promisify(execFile);
const env = { PATH: "/usr/bin:/bin" };

// The master's original channel handles all sampling. No extra SSH sessions,
// and EOF on Runner death still shuts it down. Record owner PID + start time
// before any engine can launch so services already on the image are harmless.
const monitor = `sudo -n /bin/sh -c '
echo -1000 > /proc/"$1"/oom_score_adj
case "$(cat /proc/"$2"/comm)" in sshd*) echo -1000 > /proc/"$2"/oom_score_adj ;; esac
' sh "$$" "$PPID" || :
exec /usr/bin/python3 -I -u -c '
import os, sys, json, time, shutil, subprocess
from pathlib import Path
def owners():
    result = set()
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            if proc.stat().st_uid == os.getuid():
                fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
                # An exited child waiting to be reaped cannot keep working.
                if fields[0] != "Z":
                    result.add((proc.name, fields[19]))
        except (FileNotFoundError, ProcessLookupError):
            pass
    return result
KEYS = frozenset(${JSON.stringify(memoryStatKeys)})
def sample(tokens):
    stats = {}
    for token in tokens:
        if "/" in token or token in ("", ".", ".."):
            continue
        try:
            picked = {}
            for line in (Path("/sys/fs/cgroup") / ("opensteer-" + token) / "memory.stat").read_text().splitlines():
                parts = line.split()
                if len(parts) == 2 and parts[0] in KEYS:
                    picked[parts[0]] = int(parts[1])
            stats[token] = picked
        except (OSError, ValueError):
            pass
    free = int(Path("/proc/meminfo").read_text().split("MemAvailable:")[1].split()[0])
    return [free * 1024, stats]
def idle():
    root = Path(os.environ["PCC_PRIVATE_DIR"]) / "opensteer"
    # The asynchronous rm and the SSH login processes can still be exiting.
    for _ in range(40):
        if not (owners() - baseline) and not any(root.iterdir()):
            # Docker containers generally belong to root, outside owners().
            if not shutil.which("docker"): return True
            try:
                # PCC workers use the rootful daemon. The login user is not in the docker group.
                result = subprocess.run(["sudo", "-n", "docker", "ps", "-q"], timeout=4, capture_output=True)
                return result.returncode == 0 and not result.stdout.strip()
            except subprocess.TimeoutExpired:
                return False
        time.sleep(0.1)
    return False
baseline = owners()
print("ready")
for request in sys.stdin:
    try:
        parts = request.split()
        if not parts:
            continue
        print(json.dumps(idle() if parts[0] == "idle" else sample(parts[1:])))
    except (OSError, KeyError, IndexError, ValueError):
        print("null")
'`;

export function workerControl(
  executable: string,
  socket: string,
  args: (command: string, options: string[]) => string[],
) {
  const master = spawn(executable, args(monitor, ["-M", "-S", socket]), {
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  master.stdin.on("error", () => undefined);
  const lines = createInterface({ input: master.stdout })[Symbol.asyncIterator]();
  const ready = lines.next().then(({ value }) => {
    if (value !== "ready") throw new Error("SSH control connection closed");
  });
  master.on("error", () => master.stdout.destroy());
  void ready.catch(() => undefined);
  const request = async (command: string) => {
    await ready;
    if (!master.stdin.writable) throw new Error("SSH control connection closed");
    master.stdin.write(command + "\n");
    const line = await lines.next();
    if (line.done) throw new Error("SSH control connection closed");
    return JSON.parse(line.value);
  };
  const groups = new Map<string, GroupMemory>();
  let timer: NodeJS.Timeout | undefined;
  let reading: Promise<number> | undefined;
  const sample = async () => {
    const tokens = [...groups.keys()];
    const command = tokens.length ? "sample " + tokens.join(" ") : "sample";
    const [available, stats]: [number, Record<string, string | Record<string, number>>] =
      await request(command);
    for (const token of tokens) {
      const memory = groups.get(token);
      if (memory) memory.sample(stats[token] ?? { anon: 0 }, available);
    }
    return available;
  };
  const memoryBytes = () =>
    (reading ??= sample().finally(() => {
      reading = undefined;
    }));

  // Leave room on the master for a burst of independent stops. A refused
  // channel ran no command. Never retry a lost receipt on a fresh connection.
  let active = 0;
  const waiting: (() => void)[] = [];
  const cleanup = async (token: string) => {
    if (active < cleanupConcurrency) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      const deadline = Date.now() + cleanupMs;
      for (let attempt = 0; ; attempt++) {
        try {
          return await execute(
            executable,
            args(cleanGroup(token), ["-S", socket, "-o", "ProxyCommand=false"]),
            {
              env,
              timeout: Math.max(1, deadline - Date.now()),
              killSignal: "SIGKILL",
            },
          );
        } catch (error) {
          const { stderr, code } = error as { stderr?: string; code?: number };
          if (
            attempt >= 2 ||
            code !== 255 ||
            !/refused session|session request failed|open failed|session open refused/i.test(
              stderr ?? "",
            )
          )
            throw error;
          await delay(150);
        }
      }
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
  return {
    ready,
    memoryBytes,
    idle: async () => (await request("idle")) === true,
    close: () => {
      clearInterval(timer);
      master.kill("SIGKILL");
    },
    track(token: string, availableBefore?: number, group = new GroupMemory()) {
      group.sample("", availableBefore);
      groups.set(token, group);
      timer ??= setInterval(() => void memoryBytes().catch(() => undefined), 1000).unref();
    },
    async clean(token: string) {
      const memory = groups.get(token);
      groups.delete(token);
      if (!groups.size) {
        clearInterval(timer);
        timer = undefined;
      }
      try {
        await ready;
        const { stdout } = await cleanup(token);
        const [receipt, kb, ...stat] = stdout.trim().split("\n");
        memory?.sample(stat.join("\n"), Number(kb) * 1024);
        return {
          memory,
          empty: /^empty [0-9]+ [0-9]+$/u.test(receipt ?? ""),
          peakBytes: Number(receipt?.split(" ")[2]) || undefined,
          oom: /^empty [1-9]/u.test(stdout),
        };
      } catch {
        return { empty: false, oom: false };
      }
    },
  };
}
