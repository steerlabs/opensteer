import { createId, type ThreadAccessMode } from "@opensteer/core";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import {
  ShellRelayResponseSchema,
  machineAccessPolicyDefault,
  machineAccessShareComponents,
  machineAccessShareIssues,
  machineAccessWidens,
  RunnerShellModuleSchema,
  type LiveMachineFacts,
  type MachineAccessRunContext,
  type MachineAccessRunMachine,
} from "@opensteer/protocol";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostTransport } from "@opensteer/runner-client";
import { WebSocketServer } from "ws";
import {
  formatLiveMachineFacts,
  harnessLaunchValidationHook,
  isMachineAccessEligible,
  isMachineAccessRoutes,
  isMachineAccessSetup,
  fitMachineAccessNotice,
  machineAccessLaunchIdentity,
  machineAccessNoticeMaxBytes,
  machineAccessUnavailableReason,
  machineAccessUnavailableSentence,
  noReachableComputersNotice,
  planMachineAccess,
  renderMachineAccessNotice,
  renderSshConfig,
  setupMachineAccess,
  type MachineAccessOutcome,
  type MachineAccessSetup,
  type MachineAccessUnavailableReason,
  type MachineAccessValidationCommand,
  type MachineAccessValidationHook,
} from "./machine-access-setup.js";

const executeFile = promisify(execFile);
const canonicalHostKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH";
const nativeFsHelper = resolve("apps/runner/native-fs-helper/opensteer-native-fs-test");
// Built by the root `pretest`, like the native-fs test helper above, into a directory
// named with Go's architecture names (amd64, not Node's x64).
const processSupervisor = resolve(
  "apps/desktop/generated-native",
  `${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`,
  "opensteer-process-supervisor",
);
/** What a Runner-owned launch wrapper leaves behind on every command it wraps. */
const wrapMarker = "--opensteer-wrapped";
const modelMarker = "--opensteer-model-sandbox";
const temporaryDirectories: string[] = [];
const httpServers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
  await Promise.all(
    httpServers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("Windows machine access", () => {
  it("accepts normalized drive paths and rejects aliases, devices and alternate streams", () => {
    expect(
      RunnerShellModuleSchema.parse({ hostPublicKey: canonicalHostKey, platform: "win32" })
        .platform,
    ).toBe("win32");
    expect(machineAccessShareComponents("C:\\Users\\Ada Lovelace")).toEqual([
      "C:",
      "Users",
      "Ada Lovelace",
    ]);
    for (const path of [
      "C:\\",
      "C:relative",
      "C:/one//two",
      "C:/x/../y",
      "C:/bad.",
      "C:/bad ",
      "C:/x:y",
      "C:/NUL.txt",
      "C:/COM¹",
      "C:/LPT2.log",
      "\\\\server\\share",
      "C:\\x\\",
      "C:/" + "a".repeat(256),
    ]) {
      expect(machineAccessShareComponents(path), path).toBeNull();
    }
    const root = { path: "C:\\Projects", mode: "read" as const };
    expect(machineAccessShareIssues([root, { ...root, path: "c:/PROJECTS/secret" }])).toHaveLength(
      1,
    );
    expect(machineAccessShareIssues([root, { ...root, path: "c:/projects" }])).toHaveLength(1);
    const policy = (path: string) => ({
      ...machineAccessPolicyDefault,
      shares: [{ ...root, path }],
    });
    expect(machineAccessWidens(policy(root.path), policy("c:/PROJECTS/work"))).toBe(false);
    expect(machineAccessWidens(policy("C:/Straße"), policy("C:/STRASSE"))).toBe(true);
    expect(
      machineAccessShareIssues([
        root,
        { ...root, path: "D:/Projects" },
        { ...root, path: "C:/Projects2" },
      ]),
    ).toEqual([]);
  });

  it("uses Windows OpenSSH quoting and publishes SFTP drive paths", () => {
    const target = {
      ...machine("win", "Windows"),
      commands: false,
      platform: "win32" as const,
      shares: [{ mode: "read" as const, path: "D:\\My Projects" }],
    };
    const config = renderSshConfig({
      platform: "win32",
      machines: [target],
      helperBinary: "C:\\Program Files\\Opensteer\\helper.exe",
      relaySocket: "opensteer-shell-abc",
      knownHostsPath: "C:\\User Files\\known_hosts",
    });
    expect(config).toContain(
      'ProxyCommand "C:/Program Files/Opensteer/helper.exe" ssh-proxy --relay "opensteer-shell-abc" %h',
    );
    expect(config).toContain('UserKnownHostsFile "C:/User Files/known_hosts"');
    expect(config).toContain("GlobalKnownHostsFile none");
    expect(config).not.toContain("/dev/null");
    expect(renderMachineAccessNotice({ ...machineContext(), machines: [target] })).toContain(
      "win (Windows, online): shares /D:/My Projects (read-only)",
    );
  });
});

describe("machine access eligibility", () => {
  const accessModes: readonly ThreadAccessMode[] = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ];

  it("allows every access mode on macOS, Linux and Windows by default", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      for (const accessMode of accessModes) {
        expect(isMachineAccessEligible(platform, accessMode)).toBe(true);
        expect(machineAccessUnavailableReason(platform, accessMode)).toBeUndefined();
      }
    }
  });

  it("refuses unsupported platforms regardless of access mode or driver restriction", () => {
    for (const accessMode of accessModes) {
      expect(isMachineAccessEligible("freebsd", accessMode)).toBe(false);
      expect(machineAccessUnavailableReason("freebsd", accessMode)).toBe("platform");
      expect(
        machineAccessUnavailableReason("freebsd", accessMode, { requiresFullAccess: true }),
      ).toBe("platform");
    }
  });

  it("gates requiresFullAccess drivers to full-access on macOS, Linux and Windows", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(isMachineAccessEligible(platform, "full-access", { requiresFullAccess: true })).toBe(
        true,
      );
      expect(
        machineAccessUnavailableReason(platform, "full-access", { requiresFullAccess: true }),
      ).toBeUndefined();
      for (const accessMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
        expect(isMachineAccessEligible(platform, accessMode, { requiresFullAccess: true })).toBe(
          false,
        );
        expect(
          machineAccessUnavailableReason(platform, accessMode, { requiresFullAccess: true }),
        ).toBe("driver-access-mode");
      }
    }
  });
});

describe("machine access launch setup", () => {
  it.skipIf(!hasSsh())("creates validated shims and removes the launch directory", async () => {
    const privateRoot = await temporaryDirectory("private-");
    const execute = vi.fn(executeValidationCommand);
    const setup = ready(
      await setupInWorkspace({
        accessMode: "full-access",
        environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        helperBinary: nativeFsHelper,
        machineAccess: machineContext(),
        platform: process.platform === "linux" ? "linux" : "darwin",
        privateStateRoot: privateRoot,
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://127.0.0.1:1"),
          mode: "development",
        }),
        validationHook: { execute },
      }),
    );
    expect(setup.environment.PATH?.startsWith(join(setup.launchDirectory, "bin"))).toBe(true);
    for (const name of ["ssh", "scp", "sftp"]) {
      await access(join(setup.launchDirectory, "bin", name), constants.X_OK);
      expect((await stat(join(setup.launchDirectory, "bin", name))).mode & 0o777).toBe(0o700);
    }
    expect(await readFile(join(setup.launchDirectory, "bin", "ssh"), "utf8")).toContain(
      await executableOnPath("ssh"),
    );
    expect((await stat(join(setup.launchDirectory, "ssh_config"))).mode & 0o777).toBe(0o600);
    expect(execute.mock.calls.map(([command]) => command.arguments[0])).toEqual([
      "-G",
      "ssh-proxy",
    ]);
    const launch = setup.launchDirectory;
    await setup.close();
    await expect(stat(launch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(!hasSsh())("sets up Codex at Full access on the Runner's own user", async () => {
    // Codex's own sandbox allows the relay socket once Full access turns its
    // network on, so the combination is set up and proven like any other.
    const root = await shortTemporaryDirectory("opensteer-codex-full-");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const setup = ready(
      await setupInWorkspace({
        accessMode: "full-access",
        environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        helperBinary: nativeFsHelper,
        machineAccess: machineContext(),
        platform: process.platform === "linux" ? "linux" : "darwin",
        privateStateRoot: join(root, "private"),
        temporaryDirectory: root,
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://127.0.0.1:1"),
          mode: "development",
        }),
        validationHook: { execute: executeValidationCommand },
        workspacePath: workspace,
      }),
    );

    expect(setup.machineAccessNotice).toContain("alpha");
    await setup.close();
  });

  it.skipIf(!hasSsh())("validates the launch surface with the production hook", async () => {
    const root = await shortTemporaryDirectory("opensteer-default-hook-");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const setup = ready(
      await setupInWorkspace({
        accessMode: "auto",
        environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        helperBinary: nativeFsHelper,
        machineAccess: machineContext(),
        platform: process.platform === "linux" ? "linux" : "darwin",
        privateStateRoot: join(root, "private"),
        // Nothing injects a hook, and setup must still prove its own launch
        // surface rather than omit access.
        temporaryDirectory: root,
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://127.0.0.1:1"),
          mode: "development",
        }),
        workspacePath: workspace,
      }),
    );

    expect(setup.machineAccessNotice).toContain("alpha");
    expect(setup.environment.PATH?.startsWith(join(setup.launchDirectory, "bin"))).toBe(true);
    await setup.close();
  });

  it.skipIf(!hasSsh())(
    "runs the setup probe through the Runner's process-launch wrapper",
    async () => {
      // The probe proves the launch surface only if it goes through the same
      // seam the harness process tree will; a probe that skipped the wrapper
      // would prove nothing.
      const root = await shortTemporaryDirectory("opensteer-wrapped-probe-");
      const workspace = join(root, "workspace");
      await mkdir(workspace);
      const wrapped: string[] = [];
      const execute = vi.fn(async (command: MachineAccessValidationCommand) => {
        // The wrapper's marker must survive all the way to the launch.
        expect(command.arguments[0]).toBe(wrapMarker);
        return executeValidationCommand({ ...command, arguments: command.arguments.slice(2) });
      });
      const setup = ready(
        await setupInWorkspace({
          accessMode: "auto",
          environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
          helperBinary: nativeFsHelper,
          machineAccess: machineContext(),
          platform: process.platform === "linux" ? "linux" : "darwin",
          privateStateRoot: join(root, "private"),
          temporaryDirectory: root,
          hostTransport: createHostTransport({
            hostOrigin: new URL("http://127.0.0.1:1"),
            mode: "development",
          }),
          validationHook: { execute },
          // The harness's own command sandbox wraps first, the Runner's
          // launch seam around it, exactly as a model command would be launched.
          wrapModelCommand: (launch) => ({ ...launch, args: [modelMarker, ...launch.args] }),
          wrapProcessLaunch: (launch) => {
            wrapped.push(launch.executable);
            return { ...launch, args: [wrapMarker, ...launch.args] };
          },
          workspacePath: workspace,
        }),
      );

      expect(wrapped).toEqual(["ssh", resolve(nativeFsHelper)]);
      expect(execute.mock.calls.map(([command]) => command.arguments)).toEqual([
        [wrapMarker, modelMarker, "-G", "alpha"],
        [
          wrapMarker,
          modelMarker,
          "ssh-proxy",
          "--relay",
          join(setup.launchDirectory, "relay.sock"),
          expect.stringMatching(/^rnr_/u),
        ],
      ]);
      await setup.close();
    },
  );

  it.skipIf(!hasSsh())(
    "omits access when the production hook cannot execute the managed ssh shim",
    async () => {
      const root = await shortTemporaryDirectory("opensteer-unexecutable-shim-");
      const workspace = join(root, "workspace");
      await mkdir(workspace);
      const logger = { error: vi.fn(), info: vi.fn() };
      const setup = await setupInWorkspace({
        accessMode: "auto",
        environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        helperBinary: nativeFsHelper,
        logger,
        machineAccess: machineContext(),
        platform: process.platform === "linux" ? "linux" : "darwin",
        privateStateRoot: join(root, "private"),
        temporaryDirectory: root,
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://127.0.0.1:1"),
          mode: "development",
        }),
        // The real probe, against a launch directory whose shim this Runner
        // cannot execute — what a hostile mount or a lost bit looks like.
        validationHook: {
          execute: async (command) => {
            const binDirectory = command.environment.PATH?.split(delimiter)[0] ?? "";
            await chmod(join(binDirectory, "ssh"), 0o600);
            return harnessLaunchValidationHook.execute(command);
          },
        },
        workspacePath: workspace,
      });

      expect(setup).toEqual({ reason: "probe-failed" });
      expect(await readdir(root)).toEqual(["workspace"]);
      // The unexecutable shim is skipped, PATH falls through to the ambient
      // ssh, and that ssh knows nothing of the managed alias: the probe fails
      // rather than validating a configuration the harness would never get.
      expect(logger.error).toHaveBeenCalledWith("Machine access was not set up for this Run", {
        error: "OpenSSH did not resolve the managed machine configuration as expected",
      });
    },
  );

  it.skipIf(!hasSsh())(
    "sets up through the native process supervisor, as packaged Runners launch the probe",
    async () => {
      // The packaged desktop app names its supervisor in this variable, and
      // the supervisor runs only absolute targets.
      await access(processSupervisor, constants.X_OK);
      vi.stubEnv(processSupervisorExecutableVariable, processSupervisor);
      const root = await shortTemporaryDirectory("opensteer-supervised-probe-");
      const workspace = join(root, "workspace");
      await mkdir(workspace);
      const logger = { error: vi.fn(), info: vi.fn() };
      try {
        const setup = ready(
          await setupInWorkspace({
            accessMode: "auto",
            environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            helperBinary: nativeFsHelper,
            logger,
            machineAccess: machineContext(),
            platform: process.platform === "linux" ? "linux" : "darwin",
            privateStateRoot: join(root, "private"),
            temporaryDirectory: root,
            hostTransport: createHostTransport({
              hostOrigin: new URL("http://127.0.0.1:1"),
              mode: "development",
            }),
            workspacePath: workspace,
          }),
        );
        expect(logger.error).not.toHaveBeenCalled();
        await setup.close();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(!hasSsh())("runs the probe in the Run's Workspace, shims first on PATH", async () => {
    const root = await shortTemporaryDirectory("opensteer-probe-launch-");
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const execute = vi.fn(executeValidationCommand);
    const setup = ready(
      await setupInWorkspace({
        accessMode: "auto",
        environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        helperBinary: nativeFsHelper,
        machineAccess: machineContext(),
        platform: process.platform === "linux" ? "linux" : "darwin",
        privateStateRoot: join(root, "private"),
        temporaryDirectory: root,
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://127.0.0.1:1"),
          mode: "development",
        }),
        validationHook: { execute },
        workspacePath: workspace,
      }),
    );

    for (const [command] of execute.mock.calls) {
      expect(command.workingDirectory).toBe(workspace);
      expect(command.environment.PATH?.split(delimiter)[0]).toBe(
        join(setup.launchDirectory, "bin"),
      );
    }
    await setup.close();
  });

  it.skipIf(!hasSsh())("sets up with ssh alone and still renders the notice", async () => {
    const root = await shortTemporaryDirectory("opensteer-ssh-only-");
    const clientBin = join(root, "client-bin");
    await mkdir(clientBin);
    await symlink(await executableOnPath("ssh"), join(clientBin, "ssh"));
    const setup = ready(
      await setupInWorkspace({
        accessMode: "full-access",
        // scp and sftp are absent: ssh alone is the prerequisite.
        environment: { PATH: clientBin },
        helperBinary: nativeFsHelper,
        machineAccess: machineContext(),
        platform: process.platform === "linux" ? "linux" : "darwin",
        privateStateRoot: join(root, "private"),
        temporaryDirectory: root,
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://127.0.0.1:1"),
          mode: "development",
        }),
        validationHook: { execute: executeValidationCommand },
      }),
    );

    expect(await readdir(join(setup.launchDirectory, "bin"))).toEqual(["ssh"]);
    expect(setup.machineAccessNotice).toContain(
      "alpha (macOS, online): all files; commands allowed; port forwarding allowed.",
    );
    await setup.close();
  });

  it.skipIf(!hasSsh())("reports probe failure as a reason and cleans up", async () => {
    const root = await mkdtemp("/tmp/opensteer-failed-probe-");
    temporaryDirectories.push(root);
    const logger = { error: vi.fn(), info: vi.fn() };
    const setup = await setupInWorkspace({
      accessMode: "full-access",
      environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      helperBinary: nativeFsHelper,
      logger,
      machineAccess: machineContext(),
      platform: process.platform === "linux" ? "linux" : "darwin",
      privateStateRoot: join(root, "private"),
      temporaryDirectory: root,
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://127.0.0.1:1"),
        mode: "development",
      }),
      validationHook: {
        execute: async () => {
          throw new Error("sandbox refused the relay socket");
        },
      },
    });

    expect(setup).toEqual({ reason: "probe-failed" });
    expect(await readdir(root)).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(
      "Machine access was not set up for this Run",
      expect.objectContaining({ error: "sandbox refused the relay socket" }),
    );
  });

  it("leaves no launch resources when the socket path is too long", async () => {
    const root = await temporaryDirectory("long-");
    const longBase = join(root, "x".repeat(90));
    await mkdir(longBase);
    const setup = await setupInWorkspace({
      accessMode: "full-access",
      environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      helperBinary: process.execPath,
      machineAccess: machineContext(),
      platform: "darwin",
      privateStateRoot: join(root, "private"),
      temporaryDirectory: longBase,
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://127.0.0.1:1"),
        mode: "development",
      }),
    });
    expect(setup).toEqual({ reason: "probe-failed" });
    expect(await stat(longBase).then(() => true)).toBe(true);
  });

  it("reports a Runner with no ssh client", async () => {
    const root = await temporaryDirectory("no-ssh-");
    expect(
      await setupInWorkspace({
        accessMode: "full-access",
        environment: { PATH: root },
        helperBinary: process.execPath,
        machineAccess: machineContext(),
        platform: "linux",
        privateStateRoot: join(root, "private"),
        hostTransport: createHostTransport({
          hostOrigin: new URL("http://127.0.0.1:1"),
          mode: "development",
        }),
      }),
    ).toEqual({ reason: "no-ssh" });
  });

  it("reports why a requiresFullAccess driver outside Full access has no computers", async () => {
    const root = await temporaryDirectory("codex-sandboxed-");
    const execute = vi.fn<MachineAccessValidationHook["execute"]>();
    // The sandbox denies connect() outside Full access, so nothing is built
    // and the Run is told why.
    const setup = await setupInWorkspace({
      accessMode: "auto",
      environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      helperBinary: process.execPath,
      machineAccess: machineContext(),
      platform: "linux",
      privateStateRoot: join(root, "private"),
      requiresFullAccess: true,
      hostTransport: createHostTransport({
        hostOrigin: new URL("http://127.0.0.1:1"),
        mode: "development",
      }),
      validationHook: { execute },
    });

    expect(setup).toEqual({ reason: "driver-access-mode" });
    expect(execute).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it.skipIf(!hasSsh())(
    "relays bytes after the request newline through a Host WebSocket",
    async () => {
      const host = createServer();
      httpServers.push(host);
      const webSockets = new WebSocketServer({
        maxPayload: 256 * 1024,
        perMessageDeflate: false,
        server: host,
        path: "/internal/v1/shell/connect",
      });
      webSockets.on("connection", (socket) => {
        socket.on("message", (raw) => socket.send(raw, { binary: true }));
      });
      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
      const address = host.address() as AddressInfo;
      const context = machineContext();
      const setup = await createSetup(context, new URL(`http://127.0.0.1:${address.port}`));
      const response = await relayExchange(
        join(setup.launchDirectory, "relay.sock"),
        `${JSON.stringify({ target: context.machines[0]?.runnerId })}\nssh-preface`,
        "ssh-preface",
      );
      expect(response).toBe('{"ok":true}\nssh-preface');
      await setup.close();
      for (const socket of webSockets.clients) socket.terminate();
      await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    },
  );

  it.skipIf(!hasSsh())(
    "buffers an immediate Host banner and caller bytes sent during admission",
    async () => {
      const host = createServer();
      httpServers.push(host);
      const webSockets = new WebSocketServer({
        maxPayload: 256 * 1024,
        perMessageDeflate: false,
        server: host,
        path: "/internal/v1/shell/connect",
      });
      webSockets.on("connection", (socket) => {
        socket.send(Buffer.from("host-banner"), { binary: true });
        socket.on("message", (raw) => socket.send(raw, { binary: true }));
      });
      await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
      const address = host.address() as AddressInfo;
      const context = machineContext();
      const setup = await createSetup(context, new URL(`http://127.0.0.1:${address.port}`));

      const response = await relayExchangeWrites(
        join(setup.launchDirectory, "relay.sock"),
        `${JSON.stringify({ target: context.machines[0]?.runnerId })}\n`,
        "caller-early",
        "caller-early",
      );
      expect(response).toBe('{"ok":true}\nhost-bannercaller-early');

      await setup.close();
      for (const socket of webSockets.clients) socket.terminate();
      await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    },
  );

  it.skipIf(!hasSsh())("delivers bytes the Host sends before the caller writes any", async () => {
    // The target speaks first: its SSH banner is sent the moment the session
    // activates, which can be before the relay has written its own
    // acknowledgement line. A pump attached one tick later would lose it.
    const host = createServer();
    httpServers.push(host);
    const webSockets = new WebSocketServer({
      maxPayload: 256 * 1024,
      path: "/internal/v1/shell/connect",
      perMessageDeflate: false,
      server: host,
    });
    webSockets.on("connection", (socket) => {
      socket.send(Buffer.from("SSH-2.0-Opensteer\r\n"), { binary: true });
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    const address = host.address() as AddressInfo;
    const context = machineContext();
    const setup = await createSetup(context, new URL(`http://127.0.0.1:${address.port}`));
    const response = await relayExchange(
      join(setup.launchDirectory, "relay.sock"),
      `${JSON.stringify({ target: context.machines[0]?.runnerId })}\n`,
      "SSH-2.0-Opensteer\r\n",
    );
    expect(response).toBe('{"ok":true}\nSSH-2.0-Opensteer\r\n');
    await setup.close();
    for (const socket of webSockets.clients) socket.terminate();
    await new Promise<void>((resolve) => webSockets.close(() => resolve()));
  });

  it.skipIf(!hasSsh())("returns the Host rejection sentence over the relay protocol", async () => {
    const host = createServer();
    httpServers.push(host);
    host.on("upgrade", (_request, socket) => {
      const body = JSON.stringify({
        error: { code: "reach_denied", message: "build-box does not allow access." },
      });
      socket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
    await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
    const address = host.address() as AddressInfo;
    const context = machineContext();
    const setup = await createSetup(context, new URL(`http://127.0.0.1:${address.port}`));
    const response = await relayExchange(
      join(setup.launchDirectory, "relay.sock"),
      `${JSON.stringify({ target: context.machines[0]?.runnerId })}\n`,
      "\n",
    );
    expect(JSON.parse(response)).toEqual({
      message: "build-box does not allow access.",
      ok: false,
    });
    await setup.close();
  });

  it.skipIf(!hasSsh())("parses requests and emits responses with the relay schemas", async () => {
    const setup = await createSetup(machineContext(), new URL("http://127.0.0.1:1"));
    const line = await relayExchange(join(setup.launchDirectory, "relay.sock"), "{}\n", "\n");
    expect(ShellRelayResponseSchema.parse(JSON.parse(line))).toEqual({
      message: "Shell relay request is invalid.",
      ok: false,
    });
    await setup.close();
  });
});

describe("OpenSSH configuration", () => {
  it.skipIf(!hasSsh())(
    "isolates managed aliases, preserves unmanaged user config and explicit forwarding",
    async () => {
      const root = await temporaryDirectory("ssh-config-");
      const userConfig = join(root, "user config");
      const configPath = join(root, "generated config");
      const knownHostsPath = join(root, `known hosts ' 100%`);
      const helper = join(root, `helper ' 100%`);
      await writeFile(userConfig, "Host *\n  ProxyCommand false\n  User user-config\n");
      const machines = [machine("alpha", "Alpha"), machine("build-box", "Build box")];
      const rendered = renderSshConfig({
        helperBinary: helper,
        knownHostsPath,
        machines,
        relaySocket: join(root, `relay ' 100%.sock`),
      }).replace("Include ~/.ssh/config", `Include "${userConfig}"`);
      await writeFile(configPath, rendered);

      const managed = await sshG(configPath, "alpha", [
        "-N",
        "-L",
        "127.0.0.1:8123:example.com:80",
      ]);
      expect(managed.hostname).toBe(machines[0]?.runnerId);
      expect(managed.proxycommand).toContain("ssh-proxy");
      expect(managed.proxycommand).toContain("100%");
      expect(managed.user).toBe("opensteer");
      expect(managed.clearallforwardings).toBe("no");
      expect(managed.localforward).toContain("8123");
      expect(managed.localforward).toContain("example.com");
      expect(managed.hostkeyalgorithms).toBe("ssh-ed25519");
      expect(managed.globalknownhostsfile).toBe("/dev/null");

      const unmanaged = await sshG(configPath, "example.test");
      expect(unmanaged.proxycommand).toBe("false");
      expect(unmanaged.user).toBe("user-config");
    },
  );
});

describe("machine access notice", () => {
  it("keeps the notice identical across inventory order and elapsed time", () => {
    const context = machineContext();
    const inventory = {
      ...context,
      machines: [
        ...context.machines,
        {
          ...machine("beta", "Beta"),
          status: "offline" as const,
          lastSeenAt: "2026-09-13T10:00:00.000Z",
        },
      ],
    };
    expect(renderMachineAccessNotice(inventory)).toBe(
      renderMachineAccessNotice({ ...inventory, machines: [...inventory.machines].reverse() }),
    );
  });
  it("renders online, asleep, offline, shares and omitted machines", () => {
    const context = machineContext();
    const notice = renderMachineAccessNotice({
      callerMachineName: "cloud-1",
      machines: [
        context.machines[0]!,
        {
          ...machine("build-box", "Build box"),
          commands: false,
          forwarding: false,
          lastSeenAt: "2026-09-13T10:00:00.000Z",
          shares: [{ mode: "read", path: "/srv/data" }],
          status: "offline",
        },
        { ...machine("cloud", "Cloud Computer"), platform: "linux", status: "asleep" },
      ],
      omittedMachines: 3,
    });
    expect(notice).toContain("alpha (macOS, online)");
    expect(notice).toContain("cloud (Linux, asleep, connecting wakes it)");
    expect(notice).toContain("build-box (macOS, offline)");
    expect(notice).toContain("/srv/data (read-only); commands off; port forwarding off.");
    expect(notice).toContain("commands allowed; port forwarding allowed.");
    expect(notice).toContain(
      "…and 3 more computers are not listed and cannot be addressed this Run.",
    );
    expect(notice).toContain("Details: the opensteer:computers skill");
    expect(
      renderMachineAccessNotice({ callerMachineName: "cloud-1", machines: [], omittedMachines: 0 }),
    ).toBe(noReachableComputersNotice("cloud-1"));
  });

  it("states the macOS grant per Mac and says nothing about it elsewhere", () => {
    const notice = renderMachineAccessNotice({
      callerMachineName: "cloud-1",
      machines: [
        { ...machine("granted-mac", "Granted Mac"), fullDiskAccess: true },
        { ...machine("denied-mac", "Denied Mac"), fullDiskAccess: false },
        { ...machine("unknown-mac", "Unknown Mac"), fullDiskAccess: null },
        { ...machine("build-box", "Build box"), fullDiskAccess: null, platform: "linux" },
      ],
      omittedMachines: 0,
    });
    expect(notice).toContain(
      "commands allowed; port forwarding allowed; macOS Full Disk Access on.",
    );
    expect(notice).toMatch(
      /port forwarding allowed; macOS Full Disk Access off \(some protected data may be unavailable; computerId \S+\)\./u,
    );
    const lines = notice.split("\n");
    expect(lines.find((line) => line.startsWith("- unknown-mac"))).toMatch(
      /port forwarding allowed\.$/u,
    );
    expect(lines.find((line) => line.startsWith("- build-box"))).toMatch(
      /port forwarding allowed\.$/u,
    );
    // A Linux computer has no such gate, so a clause there would describe a
    // setting the person cannot find.
    expect(lines.filter((line) => line.includes("macOS Full Disk Access"))).toHaveLength(2);
  });

  it("fits the note within the smallest per-turn context budget by dropping whole machines", () => {
    const machines = Array.from({ length: 32 }, (_, index) => ({
      ...machine(`computer-${index}`, `Computer ${index}`),
      shares: Array.from({ length: 8 }, (_, share) => ({
        mode: share % 2 === 0 ? ("read" as const) : ("read-write" as const),
        path: `/Users/person/Projects/customer-${index}/service-${share}/deployments`,
      })),
    }));
    const context: MachineAccessRunContext = {
      callerMachineName: "界".repeat(160),
      machines,
      omittedMachines: 3,
    };
    expect(Buffer.byteLength(renderMachineAccessNotice(context), "utf8")).toBeGreaterThan(
      machineAccessNoticeMaxBytes,
    );

    const fitted = fitMachineAccessNotice(context);
    const notice = renderMachineAccessNotice(fitted);
    expect(Buffer.byteLength(notice, "utf8")).toBeLessThanOrEqual(machineAccessNoticeMaxBytes);
    expect(fitted.callerMachineName).toBe(context.callerMachineName);
    expect(notice).toContain(`This Run is on ${context.callerMachineName}.`);
    expect(fitted.machines.length).toBeGreaterThan(0);
    expect(fitted.machines).toEqual(machines.slice(0, fitted.machines.length));
    expect(fitted.omittedMachines).toBe(3 + machines.length - fitted.machines.length);
    expect(notice).toContain(
      `…and ${fitted.omittedMachines} more computers are not listed and cannot be addressed this Run.`,
    );
    expect(notice).toContain("Details: the opensteer:computers skill");
    const small = machineContext();
    expect(fitMachineAccessNotice(small)).toEqual(small);
  });

  it("preserves smaller computers after a machine with oversized share paths", () => {
    const oversized = {
      ...machine("large", "Large"),
      commands: false,
      shares: Array.from({ length: 32 }, () => ({
        mode: "read" as const,
        path: `/${"界".repeat(340)}`,
      })),
    };
    const small = machine("small", "Small");
    const context = {
      callerMachineName: "cloud-1",
      machines: [oversized, small],
      omittedMachines: 0,
    };
    const fitted = fitMachineAccessNotice(context);
    expect(fitted).toEqual(context);
    const notice = renderMachineAccessNotice(fitted);
    expect(notice).toContain("32 shared folders not listed");
    expect(notice).toContain("- small (");
    expect(notice).not.toContain("界");
    expect(Buffer.byteLength(notice, "utf8")).toBeLessThanOrEqual(machineAccessNoticeMaxBytes);
  });

  it("lists complete short paths after an oversized path without changing the access snapshot", () => {
    const computer = {
      ...machine("alpha", "Alpha"),
      commands: false,
      shares: [
        { mode: "read" as const, path: `/${"x".repeat(1020)}` },
        { mode: "read-write" as const, path: "/shared" },
      ],
    };
    const context = { callerMachineName: "cloud-1", machines: [computer], omittedMachines: 0 };
    const notice = renderMachineAccessNotice(fitMachineAccessNotice(context));
    expect(notice).toContain("shares /shared (read-write); 1 shared folder not listed");
    expect(fitMachineAccessNotice(context).machines[0]?.shares).toEqual(computer.shares);
  });

  it("renders the reason when nothing is listed", () => {
    const notice = renderMachineAccessNotice(
      { callerMachineName: "cloud-1", machines: [], omittedMachines: 2 },
      "driver-access-mode",
    );
    expect(notice).toContain(
      `No computers are listed for access from this Run. ${machineAccessUnavailableSentence(
        "driver-access-mode",
      )}`,
    );
    expect(notice).toContain(
      "…and 2 more computers are not listed and cannot be addressed this Run.",
    );
    // With nothing omitted either, the standing sentence is the whole notice:
    // a resumed conversation needs one line that retires an earlier Run's list.
    expect(
      renderMachineAccessNotice(
        { callerMachineName: "cloud-1", machines: [], omittedMachines: 0 },
        "none-reachable",
      ),
    ).toBe(noReachableComputersNotice("cloud-1"));
  });

  it.skipIf(!hasSsh())("addresses exactly the computers the note lists", async () => {
    const listed = machine("alpha", "Alpha");
    const oversized = {
      ...machine("beta", "Beta"),
      commands: false,
      shares: Array.from({ length: 32 }, (_, share) => ({
        mode: "read" as const,
        path: `/Users/person/Projects/${"x".repeat(90)}/${share}`,
      })),
    };
    const context = {
      callerMachineName: "cloud-1",
      machines: [
        listed,
        oversized,
        ...Array.from({ length: 30 }, (_, index) => ({
          ...machine(`extra-${index}`, `Extra ${index}`),
          commands: false,
        })),
      ],
      omittedMachines: 0,
    };
    const fitted = fitMachineAccessNotice(context);
    const setup = await createSetup(context, new URL("http://127.0.0.1:1"));
    try {
      expect(setup.machineAccessNotice).toContain("- alpha (");
      expect(setup.machineAccessNotice).toContain("- beta (");
      expect(fitted.omittedMachines).toBeGreaterThan(0);
      expect(setup.machineAccessNotice).toContain(
        `…and ${fitted.omittedMachines} more computers are not listed`,
      );
      const sshConfig = await readFile(join(setup.launchDirectory, "ssh_config"), "utf8");
      expect(sshConfig).toContain("Host alpha");
      expect(sshConfig).toContain("Host beta");
      for (const computer of context.machines) {
        expect(sshConfig.includes(`Host ${computer.alias}\n`)).toBe(
          fitted.machines.includes(computer),
        );
      }
    } finally {
      await setup.close();
    }
  });

  it("formats live facts tersely on the caller line and each machine line, omitting unknowns", () => {
    const gb = 1024 ** 3;
    expect(
      formatLiveMachineFacts({
        cpuCount: 16,
        memoryAvailableBytes: 41 * gb,
        memoryTotalBytes: 64 * gb,
        loadAverage1m: 2.14,
        power: { batteryPercent: 38, source: "battery" },
        runningTasks: 2,
      }),
    ).toBe("41 of 64 GB memory free, load 2.1 on 16 CPUs, 2 tasks running, on battery 38%");
    expect(
      formatLiveMachineFacts({
        cpuCount: 8,
        memoryAvailableBytes: Math.round(4.26 * gb),
        memoryTotalBytes: 8 * gb,
        runningTasks: 1,
      }),
    ).toBe("4.3 of 8 GB memory free, 8 CPUs, 1 task running");
    expect(
      formatLiveMachineFacts({
        cpuCount: 8,
        memoryAvailableBytes: 12 * gb,
        memoryTotalBytes: 16 * gb,
        power: { source: "ac" },
        runningTasks: 0,
      }),
    ).toBe("12 of 16 GB memory free, 8 CPUs, 0 tasks running, plugged in");

    const notice = renderMachineAccessNotice({
      callerIsHome: false,
      callerMachineName: "Laptop",
      live: {
        cpuCount: 10,
        memoryAvailableBytes: 12 * gb,
        memoryTotalBytes: 24 * gb,
        power: { batteryPercent: 38, source: "battery" },
        runningTasks: 1,
      },
      machines: [
        {
          ...machine("home-mac", "Home Mac"),
          agentHomePath: "/Users/person/Opensteer",
          home: true,
          live: {
            cpuCount: 16,
            memoryAvailableBytes: 41 * gb,
            memoryTotalBytes: 64 * gb,
            power: { source: "ac" },
            runningTasks: 2,
          },
        },
      ],
      omittedMachines: 0,
    });
    expect(notice).toContain(
      "This Run is on Laptop (12 of 24 GB memory free, 10 CPUs, 1 task running, on battery 38%).",
    );
    expect(notice).toContain(
      "This Run works in a working folder on this computer. The Agent home (AGENTS.md, memory/, skills/, the person's files, published apps) is /Users/person/Opensteer on home-mac: read and write it there over ssh.",
    );
    expect(notice).toContain(
      "- home-mac (macOS, online, Home computer, 41 of 64 GB memory free, 16 CPUs, 2 tasks running, plugged in):",
    );
  });

  it("explains when the Run is away and the Home computer is unreachable", () => {
    const noticeEmpty = renderMachineAccessNotice({
      callerIsHome: false,
      callerMachineName: "Laptop",
      machines: [],
      omittedMachines: 0,
    });
    expect(noticeEmpty).toContain(
      "This Run works in a working folder on this computer. The Agent home (AGENTS.md, memory/, skills/, the person's files, published apps) is on the Home computer, which this Run cannot reach.",
    );

    const noticeOther = renderMachineAccessNotice({
      callerIsHome: false,
      callerMachineName: "Laptop",
      machines: [machine("build-box", "Build box")],
      omittedMachines: 0,
    });
    expect(noticeOther).toContain(
      "This Run works in a working folder on this computer. The Agent home (AGENTS.md, memory/, skills/, the person's files, published apps) is on the Home computer, which this Run cannot reach.",
    );
  });

  it("keeps the Home computer and Agent home sentence last to drop under the 3 KiB cap", () => {
    const gb = 1024 ** 3;
    const homeMachine: MachineAccessRunMachine = {
      ...machine("zulu-home", "Zulu Home"),
      agentHomePath: "/Users/person/Opensteer",
      home: true,
      live: {
        cpuCount: 16,
        memoryAvailableBytes: 41 * gb,
        memoryTotalBytes: 64 * gb,
        power: { source: "ac" },
        runningTasks: 2,
      },
    };
    const others = Array.from({ length: 30 }, (_, index) => ({
      ...machine(`computer-${index}`, `Computer ${index}`),
      shares: Array.from({ length: 6 }, (_, share) => ({
        mode: "read-write" as const,
        path: `/Users/person/Projects/customer-${index}/service-${share}/deployments`,
      })),
    }));
    const context: MachineAccessRunContext = {
      callerIsHome: false,
      callerMachineName: "Laptop",
      machines: [...others, homeMachine],
      omittedMachines: 0,
    };
    const fitted = fitMachineAccessNotice(context);
    const notice = renderMachineAccessNotice(fitted);
    expect(Buffer.byteLength(notice, "utf8")).toBeLessThanOrEqual(machineAccessNoticeMaxBytes);
    expect(fitted.callerIsHome).toBe(false);
    expect(fitted.machines.some((entry) => entry.home)).toBe(true);
    expect(notice).toContain("/Users/person/Opensteer on zulu-home");
    expect(fitted.omittedMachines).toBeGreaterThan(0);
  });

  it("fits 32 long-named computers with live facts under the cap, routes independent of the numbers", () => {
    const gb = 1024 ** 3;
    const facts = (seed: number): LiveMachineFacts => ({
      cpuCount: 128 + seed,
      loadAverage1m: 123.45 + seed,
      memoryAvailableBytes: (512 + seed) * gb,
      memoryTotalBytes: 1024 * gb,
      power: { batteryPercent: 100, source: "battery" },
      runningTasks: 1000 + seed,
    });
    const long = (index: number) => `${String(index).padStart(2, "0")}-${"x".repeat(60)}`;
    const others = Array.from({ length: 31 }, (_, index) => ({
      ...machine(long(index), `${"Computer ".repeat(17)}${index}`.slice(0, 160)),
      shares: [
        { mode: "read-write" as const, path: `/Users/${"person".repeat(20)}/Projects/${index}` },
      ],
    }));
    const home: MachineAccessRunMachine = {
      ...machine(`zz-${"h".repeat(60)}`, "H".repeat(160)),
      agentHomePath: `/Users/${"person".repeat(20)}/Opensteer`,
      home: true,
    };
    const context = (seed: number): MachineAccessRunContext => ({
      callerIsHome: false,
      callerMachineName: "C".repeat(160),
      live: facts(seed),
      machines: [...others, home].map((entry) => ({ ...entry, live: facts(seed) })),
      omittedMachines: 0,
    });
    const first = fitMachineAccessNotice(context(0));
    const notice = renderMachineAccessNotice(first);
    expect(Buffer.byteLength(notice, "utf8")).toBeLessThanOrEqual(machineAccessNoticeMaxBytes);
    expect(first.machines.some((entry) => entry.home)).toBe(true);
    expect(notice).toContain(`/Users/${"person".repeat(20)}/Opensteer on zz-${"h".repeat(60)}`);
    expect(first.omittedMachines + first.machines.length).toBe(32);
    // Room was kept for the facts, so every computer kept shows them.
    expect(first.live).toBeDefined();
    expect(first.machines.every((entry) => entry.live !== undefined)).toBe(true);
    // Other numbers keep exactly the same computers (and so the same warm-engine routes).
    const routes = (fitted: MachineAccessRunContext) =>
      fitted.machines.map((entry) => entry.runnerId);
    expect(routes(fitMachineAccessNotice(context(7)))).toEqual(routes(first));
    expect(routes(fitMachineAccessNotice(context(900)))).toEqual(routes(first));
  });

  it("leaves facts too wide for their room off other computers first, the Home's last", () => {
    const wide: LiveMachineFacts = {
      cpuCount: 65_536,
      loadAverage1m: 999_999.9,
      memoryAvailableBytes: 2 ** 50,
      memoryTotalBytes: 2 ** 50,
      power: { batteryPercent: 100, source: "battery" },
      runningTasks: 1_000_000_000,
    };
    const others = Array.from({ length: 31 }, (_, index) => ({
      ...machine(`${String(index).padStart(2, "0")}-${"x".repeat(60)}`, `Computer ${index}`),
      live: wide,
    }));
    const home: MachineAccessRunMachine = {
      ...machine(`zz-${"h".repeat(60)}`, "Home"),
      agentHomePath: "/Users/person/Opensteer",
      home: true,
      live: wide,
    };
    const fitted = fitMachineAccessNotice({
      callerIsHome: false,
      callerMachineName: "Laptop",
      live: wide,
      machines: [...others, home],
      omittedMachines: 0,
    });
    expect(Buffer.byteLength(renderMachineAccessNotice(fitted), "utf8")).toBeLessThanOrEqual(
      machineAccessNoticeMaxBytes,
    );
    const homeEntry = fitted.machines.find((entry) => entry.home);
    const othersKept = fitted.machines.filter((entry) => !entry.home);
    expect(homeEntry).toBeDefined();
    // Whatever was left off, it was another computer's facts before the Home's or this Run's.
    if (homeEntry?.live === undefined) expect(othersKept.every((entry) => !entry.live)).toBe(true);
    if (fitted.live === undefined) expect(homeEntry?.live).toBeUndefined();
    expect(othersKept.some((entry) => entry.live === undefined)).toBe(true);
  });

  it("says the Home computer cannot be reached when an away Run's list leaves it off", () => {
    const notice = renderMachineAccessNotice({
      callerIsHome: false,
      callerMachineName: "Laptop",
      machines: [machine("build-box", "Build box")],
      omittedMachines: 2,
    });
    expect(notice).toContain("is on the Home computer, which this Run cannot reach.");
    expect(notice).not.toContain("over ssh.");
  });

  it.skipIf(!hasSsh())(
    "leaves warm-engine launch identity unchanged when live facts move",
    async () => {
      const gb = 1024 ** 3;
      const base = machineContext();
      const first = await planMachineAccess({
        accessMode: "full-access",
        environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        helperBinary: nativeFsHelper,
        machineAccess: {
          ...base,
          live: {
            cpuCount: 8,
            memoryAvailableBytes: 4 * gb,
            memoryTotalBytes: 16 * gb,
            power: { batteryPercent: 90, source: "battery" },
            runningTasks: 1,
          },
          machines: [
            {
              ...base.machines[0]!,
              live: {
                cpuCount: 16,
                memoryAvailableBytes: 40 * gb,
                memoryTotalBytes: 64 * gb,
                power: { source: "ac" },
                runningTasks: 0,
              },
            },
          ],
        },
        platform: process.platform === "linux" ? "linux" : "darwin",
      });
      const second = await planMachineAccess({
        accessMode: "full-access",
        environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        helperBinary: nativeFsHelper,
        machineAccess: {
          ...base,
          live: {
            cpuCount: 8,
            memoryAvailableBytes: 11 * gb,
            memoryTotalBytes: 16 * gb,
            power: { batteryPercent: 25, source: "battery" },
            runningTasks: 4,
          },
          machines: [
            {
              ...base.machines[0]!,
              live: {
                cpuCount: 16,
                memoryAvailableBytes: 18 * gb,
                memoryTotalBytes: 64 * gb,
                power: { source: "ac" },
                runningTasks: 5,
              },
            },
          ],
        },
        platform: process.platform === "linux" ? "linux" : "darwin",
      });
      expect(isMachineAccessRoutes(first)).toBe(true);
      expect(isMachineAccessRoutes(second)).toBe(true);
      expect(machineAccessLaunchIdentity(first)).toBe(machineAccessLaunchIdentity(second));
    },
  );
});

function machine(alias: string, name: string): MachineAccessRunMachine {
  return {
    alias,
    commands: true,
    forwarding: true,
    fullDiskAccess: null,
    hostPublicKey: canonicalHostKey,
    lastSeenAt: null,
    name,
    platform: "darwin",
    runnerId: createId("runner"),
    shares: [{ mode: "read-write", path: "/Users/test/Projects" }],
    status: "online",
  };
}

function machineContext(): MachineAccessRunContext {
  return {
    callerMachineName: "cloud-1",
    machines: [machine("alpha", "Alpha")],
    omittedMachines: 0,
  };
}

/**
 * A launch directory whose relay socket path stays inside the 100-byte limit,
 * which the default macOS temporary directory alone does not leave room for.
 */
async function shortTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join("/tmp", prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

/**
 * Setup always belongs to a Run, and the Run's Workspace is where the setup
 * probe runs. A test that does not care which directory that is gets one.
 */
type SetupOptions = Omit<
  Parameters<typeof setupMachineAccess>[0],
  "plan" | "workspacePath" | "wrapModelCommand" | "wrapProcessLaunch"
> &
  Parameters<typeof planMachineAccess>[0] & {
    readonly workspacePath?: string;
    readonly wrapModelCommand?: Parameters<typeof setupMachineAccess>[0]["wrapModelCommand"];
    readonly wrapProcessLaunch?: Parameters<typeof setupMachineAccess>[0]["wrapProcessLaunch"];
  };

/** A launch as a Run gets one: its plan's notice beside the engine's directory. */
type NoticedOutcome =
  | (MachineAccessSetup & { readonly machineAccessNotice: string })
  | {
      readonly reason: MachineAccessUnavailableReason;
    };

async function setupInWorkspace(options: SetupOptions): Promise<NoticedOutcome> {
  const plan = await planMachineAccess(options);
  if (!isMachineAccessRoutes(plan)) return plan;
  const outcome: MachineAccessOutcome = await setupMachineAccess({
    workspacePath: tmpdir(),
    // Most tests do not care how the Runner starts a process, only that the
    // probe goes through whatever seams there are: the identity wrappers.
    wrapModelCommand: (launch) => launch,
    wrapProcessLaunch: (launch) => launch,
    ...options,
    plan,
  });
  return isMachineAccessSetup(outcome) ? { ...outcome, machineAccessNotice: plan.notice } : outcome;
}

/**
 * The setup a test expects to have, named so a regression reports the reason
 * the Run got instead of failing later on a missing property.
 */
function ready(
  outcome: NoticedOutcome,
): MachineAccessSetup & { readonly machineAccessNotice: string } {
  if (!("machineAccessNotice" in outcome)) {
    throw new Error(`Machine access was unavailable: ${outcome.reason}`);
  }
  return outcome;
}

/** A launch whose relay a Run holds, with every listed computer as a target. */
async function createSetup(context: MachineAccessRunContext, hostUrl: URL) {
  const setup = ready(
    await setupInWorkspace({
      accessMode: "full-access",
      environment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      helperBinary: nativeFsHelper,
      machineAccess: context,
      platform: process.platform === "linux" ? "linux" : "darwin",
      privateStateRoot: join(tmpdir(), "opensteer-private-test"),
      hostTransport: createHostTransport({ hostOrigin: hostUrl, mode: "development" }),
    }),
  );
  setup.relay.bind({
    credentials: { agentTools: "agent-token" },
    runId: createId("run"),
    targets: context.machines.map((machine) => machine.runnerId),
  });
  return setup;
}

async function executeValidationCommand(
  command: MachineAccessValidationCommand,
): Promise<{ readonly stdout: string }> {
  const result = await executeFile(command.executable, [...command.arguments], {
    encoding: "utf8",
    env: { ...command.environment },
  });
  return { stdout: result.stdout };
}

async function relayExchange(socketPath: string, input: string, terminal: string): Promise<string> {
  return new Promise((resolveExchange, reject) => {
    const socket = createConnection(socketPath);
    let output = "";
    const timer = setTimeout(() => reject(new Error("Relay exchange timed out")), 2_000);
    timer.unref();
    socket.once("connect", () => socket.write(input));
    socket.on("data", (chunk) => {
      output += chunk.toString("utf8");
      if (output.endsWith(terminal)) {
        clearTimeout(timer);
        socket.destroy();
        resolveExchange(output);
      }
    });
    socket.once("error", reject);
  });
}

async function relayExchangeWrites(
  socketPath: string,
  requestLine: string,
  earlyBytes: string,
  terminal: string,
): Promise<string> {
  return new Promise((resolveExchange, reject) => {
    const socket = createConnection(socketPath);
    let output = "";
    const timer = setTimeout(() => reject(new Error("Relay exchange timed out")), 2_000);
    timer.unref();
    socket.once("connect", () => {
      socket.write(requestLine);
      socket.write(earlyBytes);
    });
    socket.on("data", (chunk) => {
      output += chunk.toString("utf8");
      if (output.endsWith(terminal)) {
        clearTimeout(timer);
        socket.destroy();
        resolveExchange(output);
      }
    });
    socket.once("error", reject);
  });
}

function hasSsh(): boolean {
  return process.platform !== "win32";
}

async function executableOnPath(name: string): Promise<string> {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = resolve(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue in PATH order.
    }
  }
  throw new Error(`${name} is not on PATH`);
}

async function sshG(
  configPath: string,
  alias: string,
  options: readonly string[] = [],
): Promise<Readonly<Record<string, string>>> {
  const result = await executeFile("ssh", ["-G", ...options, alias, "-F", configPath], {
    encoding: "utf8",
  });
  const parsed: Record<string, string> = {};
  for (const line of result.stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) parsed[line.slice(0, space)] ??= line.slice(space + 1);
  }
  return parsed;
}
