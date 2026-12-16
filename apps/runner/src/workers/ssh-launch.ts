import type { GroupMemory } from "./group-memory.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import {
  lstatSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  spawnSupervised,
  type HarnessProcessLaunch,
  type HarnessProcessLaunchWrapper,
  type HarnessWorkerLaunch,
  type SupervisedProcess,
} from "@opensteer/harness";
import { workerControl } from "./worker-control.js";
import { enterGroup } from "./worker-commands.js";
import type { WorkerConnection, WorkerLayout } from "./pcc-client.js";

function shared(layout: WorkerLayout, path: string, writable = false): boolean {
  if (!isAbsolute(path) || path.split("/").includes("..")) return false;
  const allowed = (name: string) => {
    const under = (root: string) =>
      name === root || name.startsWith(root === "/" ? "/" : root + "/");
    return (
      !layout.private.some(under) &&
      (layout.readWrite.some(under) || (!writable && layout.readOnly.some(under)))
    );
  };
  if (!allowed(resolve(path))) return false;
  // The MCP file, instructions and store entries may be created later.
  // Resolve their existing prefix too, including symlinks out of the share.
  let parent = path;
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
  return allowed(resolve(realpathSync.native(parent), relative(parent, path)));
}

export function sharedLaunch(
  layout: WorkerLayout,
  input: Pick<WorkerStart, "checks" | "cwd">,
  plan: HarnessWorkerLaunch,
  executable: string,
  inaccessible: () => void,
) {
  const { checks } = input;
  if (checks?.executables.some((path) => !shared(layout, path))) {
    inaccessible();
    return false;
  }
  const read = [
    input.cwd,
    executable,
    plan.script,
    ...(plan.requiredDirectories ?? []),
    ...(plan.requiredFiles ?? []),
    ...(checks?.files ?? []),
    ...(checks?.directories ?? []),
  ];
  const write = [
    plan.store,
    ...plan.links.map((name) => join(plan.store, name)),
    plan.mcpConfig,
    checks?.instructions,
    ...(checks?.writable ?? []),
  ];
  return (
    read.every((path) => path === undefined || shared(layout, path)) &&
    write.every((path) => path === undefined || shared(layout, path, true))
  );
}

// SSH's stdin is two length-prefixed JSON frames, then the engine's ordinary
// protocol. Never read ahead into that protocol. No secret file, shell
// interpolation of the launch, or credential-bearing command line.
const bootstrap = `
import json, os, struct, sys
from pathlib import Path
def frame():
    def read(n):
        data = bytearray()
        while len(data) < n:
            chunk = os.read(0, n - len(data))
            if not chunk: sys.exit(1)
            data.extend(chunk)
        return data
    return json.loads(read(struct.unpack(">I", read(4))[0]))
os.umask(0o077)
plan = frame()
layout = plan["layout"]
checks = plan.get("checks", {})
def shared(name, writable=False):
    path = Path(name)
    if not path.is_absolute() or ".." in path.parts: sys.exit(1)
    for p in (path, path.resolve()):
        if any(p.is_relative_to(root) for root in layout["private"]): sys.exit(1)
        if not any(p.is_relative_to(root) for root in layout["readWrite"] + ([] if writable else layout["readOnly"])): sys.exit(1)
    return path
def readable(name):
    path = shared(name)
    if not path.is_file() or not os.access(path, os.R_OK): sys.exit(1)
def directory(name, writable=False):
    path = shared(name, writable)
    if not path.is_dir() or not os.access(path, os.R_OK | os.X_OK | (os.W_OK if writable else 0)): sys.exit(1)
os.chdir(shared(plan["cwd"]))
exe = plan["resolvedExecutable"]
for name in [exe, *checks.get("executables", [])]:
    path = shared(name)
    if not path.is_file() or not os.access(path, os.X_OK): sys.exit(1)
if "script" in plan: readable(plan["script"])
if "mcpConfig" in plan:
    if shared(plan["mcpConfig"]).read_text() != sys.argv[1]: sys.exit(1)
for name in checks.get("files", []): readable(name)
for name in checks.get("directories", []): directory(name)
for name in checks.get("writable", []): directory(name, True)
if "instructions" in checks:
    shared(checks["instructions"], True).mkdir(mode=0o700, exist_ok=True)
    directory(checks["instructions"], True)
for name in plan.get("requiredDirectories", []): directory(name)
for name in plan.get("requiredFiles", []): readable(name)
store = shared(plan["store"], True)
base = Path(os.environ["PCC_PRIVATE_DIR"])
if not base.is_absolute(): sys.exit(1)
home = base / "opensteer" / sys.argv[1]
home.mkdir(parents=True)
for name in plan["links"]:
    target = shared(store / name, True)
    target.mkdir(parents=True, exist_ok=True)
    directory(target, True)
    (home / name).symlink_to(target)
for name, content in plan.get("files", {}).items():
    (home / name).write_text(content)
private = {plan["homeVariable"]: str(home), "PCC_PRIVATE_DIR": str(base)}
for key, name in dict(XDG_CACHE_HOME="cache", XDG_STATE_HOME="state", TMPDIR="tmp", **plan.get("directories", {})).items():
    (home / name).mkdir()
    private[key] = str(home / name)
private["TMP"] = private["TEMP"] = private["TMPDIR"]
for key in ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"):
    if key in os.environ: private[key] = os.environ[key]
defaults = {"UV_LINK_MODE": "copy"}
try:
    available = int(Path("/proc/meminfo").read_text().split("MemAvailable:")[1].split()[0])
except (OSError, ValueError, IndexError):
    available = 0
print("ready", available, flush=True)
launch = frame()
os.execve(exe, [exe, *launch["args"]], {**defaults, **launch["environment"], **private})
`;

function send(process: SupervisedProcess, value: unknown) {
  const data = Buffer.from(JSON.stringify(value));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  process.child.stdin.write(Buffer.concat([length, data]));
}

export interface WorkerRun {
  disconnect?(): Promise<void>;
  readonly wrap: HarnessProcessLaunchWrapper;
  close(): Promise<{
    empty: boolean;
    oom: boolean;
    engineLost?: boolean;
    peakBytes?: number | undefined;
    memory?: GroupMemory | undefined;
  }>;
}

export interface WorkerStart {
  readonly retired?: () => boolean;
  readonly memory?: GroupMemory;
  readonly plan: HarnessWorkerLaunch;
  readonly layout: WorkerLayout;
  readonly resolvedExecutable: string;
  readonly checks?: {
    readonly directories: readonly string[];
    readonly writable: readonly string[];
    readonly files: readonly string[];
    readonly executables: readonly string[];
    readonly instructions: string;
  };
  readonly cwd: string;
  readonly urls: readonly string[];
  readonly contain: HarnessProcessLaunchWrapper;
  readonly signal: AbortSignal;
  readonly shutdown: AbortSignal;
  readonly onLocal: () => void;
  readonly onRemote: () => void;
  readonly mark?: ((step: string) => void) | undefined;
}

// The driver has already selected an ephemeral login and omitted its
// ordinary profile. Preserve that isolation when the ready SSH connection
// disappears before the first launch write, including the shared transcripts.
function startLocal(input: WorkerStart, launch: HarnessProcessLaunch, signal?: AbortSignal) {
  const home = mkdtempSync(join(tmpdir(), "opensteer-run-"));
  const remove = () => rm(home, { recursive: true, force: true }).catch(() => undefined);
  try {
    const { plan } = input;
    const environment: Record<string, string> = {
      ...launch.environment,
      [plan.homeVariable]: home,
    };
    delete environment.PCC_PRIVATE_DIR;
    for (const name of plan.links) symlinkSync(join(plan.store, name), join(home, name));
    for (const [name, content] of Object.entries(plan.files ?? {}))
      writeFileSync(join(home, name), content, { mode: 0o600, flag: "wx" });
    for (const [key, name] of Object.entries({
      XDG_CACHE_HOME: "cache",
      XDG_STATE_HOME: "state",
      TMPDIR: "tmp",
      ...plan.directories,
    })) {
      environment[key] = join(home, name);
      mkdirSync(environment[key], { mode: 0o700 });
    }
    environment.TMP = environment.TEMP = environment.TMPDIR!;
    const local = spawnSupervised({
      ...input.contain({ ...launch, executable: input.resolvedExecutable, environment }),
      ...(signal ? { signal } : {}),
    });
    void local.exited.then(remove, remove);
    return local;
  } catch (error) {
    void remove();
    throw error;
  }
}

export async function pinnedSsh(id: string, ssh: WorkerConnection, executable = "/usr/bin/ssh") {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-ssh-"));
  const remove = () => rm(directory, { recursive: true, force: true });
  const known = join(directory, "known_hosts");
  try {
    await writeFile(known, id + " " + ssh.hostKey + "\n", { mode: 0o600 });
  } catch (error) {
    await remove();
    throw error;
  }
  const args = (command: string, forwards: string[] = []) => [
    "-F",
    "/dev/null",
    "-T",
    ...[
      "BatchMode=yes",
      "IdentitiesOnly=yes",
      "IdentityAgent=none",
      "StrictHostKeyChecking=yes",
      "HostKeyAlias=" + id,
      "UserKnownHostsFile=" + known,
      "GlobalKnownHostsFile=/dev/null",
      "ExitOnForwardFailure=yes",
      "ServerAliveInterval=5",
      "ServerAliveCountMax=3",
      "ConnectTimeout=12",
    ].flatMap((option) => ["-o", option]),
    "-i",
    ssh.identityFile,
    "-p",
    String(ssh.port),
    ...forwards,
    "--",
    ssh.user + "@" + ssh.address,
    command,
  ];
  const environment = { PATH: "/usr/bin:/bin" };
  // Engine connections and their reverse forwards belong to individual
  // supervised Runs. Keep cleanup independent of their containment scopes.
  const control = workerControl(executable, join(directory, "control"), args);
  const close = async () => {
    control.close();
    await remove();
  };
  function attempt(input: WorkerStart): WorkerRun & {
    ready: Promise<void>;
    exit: SupervisedProcess["exited"];
    disconnect: () => Promise<void>;
  } {
    const token = randomUUID();
    const command = `${enterGroup(token)}
exec /usr/bin/python3 -I -c '${bootstrap}' ${token}`;
    // Both servers bind port zero on the *same* computer and keep listening
    // for the Run. All active ports are consequently distinct, even for
    // concurrent starts. A worker-local listener conflict fails before ready.
    const forwards = input.urls.flatMap((url) => {
      const { port } = new URL(url);
      return ["-R", `127.0.0.1:${port}:127.0.0.1:${port}`];
    });
    input.mark?.("sshSpawn");
    const child = spawnSupervised(
      input.contain({ executable, args: args(command, forwards), cwd: input.cwd, environment }),
    );
    child.child.stdin.on("error", () => undefined);
    let cleaned: ReturnType<WorkerRun["close"]> | undefined;
    const clean = () => (cleaned ??= control.clean(token));
    let engineLost = false;
    void child.exited.then((exit) => {
      // SIGKILL is reported by SSH as 255 (or 137 through a shell).
      engineLost = !cleaned && (exit.code === 255 || exit.code === 137);
      return clean();
    }, clean);
    async function terminate() {
      // Keep stdio connected while the remote tree handles TERM.
      await clean();
      await child.terminate(0).catch(() => undefined);
    }
    let availableBefore = 0;
    let started = false;
    let closed = false;
    let config: string | undefined;
    const ready = async () => {
      const {
        credentials: _,
        relay: __,
        signInFailure: ___,
        signInRefused: ____,
        ...layout
      } = input.plan;
      // Prove that this worker can read the actual private MCP path,
      // without writing a credential until the SDK supplies it.
      if (layout.mcpConfig) {
        await writeFile(layout.mcpConfig, token, { flag: "wx", mode: 0o600 });
        config = layout.mcpConfig;
      }
      send(child, {
        ...layout,
        cwd: input.cwd,
        layout: input.layout,
        resolvedExecutable: input.resolvedExecutable,
        checks: input.checks,
      });
      const stdout = child.child.stdout;
      const exited = child.exited.then(() => {
        throw new Error("Worker disconnected during startup");
      });
      let line = "";
      while (!line.includes("\n")) {
        await Promise.race([once(stdout, "readable", { signal: input.signal }), exited]);
        const data = stdout.read();
        if (!data) throw new Error("Worker closed stdout");
        line += data.toString();
        if (line.length > 24) throw new Error("Invalid worker startup");
      }
      const match = /^ready ([0-9]+)\n$/u.exec(line);
      if (!match || cleaned || child.child.stdin.destroyed)
        throw new Error("Invalid worker startup");
      availableBefore = Number(match[1]) * 1024;
      if (!availableBefore) throw new Error("Worker memory unavailable");
      input.memory?.sample("", availableBefore);
    };
    return {
      ready: Promise.all([ready(), control.ready]).then(() => undefined),
      exit: child.exited,
      // Retirement can interrupt a prepared SSH connection. The driver
      // still owns its MCP config until it asks to launch or finishes.
      disconnect: terminate,
      wrap: (launch) => ({
        ...launch,
        start(signal) {
          signal?.throwIfAborted();
          input.shutdown.throwIfAborted();
          if (started || closed) throw new Error("Worker session is no longer available");
          if (
            launch.cwd !== input.cwd ||
            launch.executable !== input.plan.executable ||
            (input.plan.script && !launch.args.includes(input.plan.script))
          )
            throw new Error("Worker launch changed after validation");
          started = true;
          if (
            input.retired?.() ||
            cleaned ||
            !child.child.stdin.writable ||
            child.child.exitCode !== null ||
            child.child.signalCode !== null
          ) {
            input.onLocal();
            void child.terminate(0).catch(() => undefined);
            return startLocal(input, launch, signal);
          }
          // From the first write attempt even a stream error can mean a
          // partial or completed frame. Never send a second launch.
          signal?.addEventListener(
            "abort",
            () => {
              void terminate();
            },
            { once: true },
          );
          control.track(token, availableBefore, input.memory);
          input.onRemote();
          send(child, launch);
          input.mark?.("execveSent");
          return { ...child, terminate };
        },
      }),
      async close() {
        closed = true;
        await terminate();
        if (config) await rm(config, { force: true }).catch(() => undefined);
        return { ...(await clean()), ...(engineLost ? { engineLost } : {}) };
      },
    };
  }
  function start(input: WorkerStart): WorkerRun & { ready: Promise<void> } {
    let current = attempt(input);
    let closed = false;
    // MaxStartups can drop a connection after TCP accept. Only retry SSH
    // exit 255 during bootstrap, before a launch wrapper is ever exposed.
    const ready = current.ready.catch(async (error: unknown) => {
      const exit = await Promise.race([current.exit, delay(100)]);
      if (input.signal.aborted || !exit || exit.code !== 255) throw error;
      await current.close();
      input.signal.throwIfAborted();
      if (closed) throw error;
      current = attempt(input);
      await current.ready;
    });
    return {
      ready,
      wrap: (launch) => current.wrap(launch),
      disconnect: () => current.disconnect!(),
      close: () => {
        closed = true;
        return current.close();
      },
    };
  }
  return { start, close, idle: control.idle, memoryBytes: control.memoryBytes };
}
