import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixtures from "./fixtures/v1.json" with { type: "json" };
import { desktopBrowserExit } from "./macos.js";
import { HelperOwnerConflict, type HelperCall } from "./helper.js";

const isMac = process.platform === "darwin";

function createPackagedApp(addonSource: string, helperBinary?: Buffer) {
  const root = mkdtempSync(join(tmpdir(), "home-exit-macos-"));
  const resources = join(root, "Contents", "Resources");
  const dataDirectory = join(root, "data");
  const socketPath = join(root, "home-exit.sock");
  const helperBinaryPath = join(root, "Contents", "Library", "HelperTools", "opensteer-home-exit");
  mkdirSync(join(resources, "home-exit"), { recursive: true });
  mkdirSync(join(root, "Contents", "Library", "HelperTools"), { recursive: true });
  mkdirSync(dataDirectory, { recursive: true });
  writeFileSync(join(resources, "home-exit", "service.node"), addonSource);
  if (helperBinary) writeFileSync(helperBinaryPath, helperBinary);
  return { root, resources, dataDirectory, socketPath, helperBinaryPath };
}

function fakeHelper() {
  return vi.fn(async (op: string) => {
    const name = (
      {
        status: "status_idle_no_key",
        key: "key_create",
        target: "target_apply_direct",
        "key/remove": "key_remove",
        "target/remove": "target_remove",
        stop: "stop",
      } as Record<string, string>
    )[op];
    return fixtures.examples.find((e) => e.name === name)!.answer;
  }) as unknown as HelperCall & ReturnType<typeof vi.fn>;
}

describe.skipIf(!isMac)("desktopBrowserExit on macOS", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("starts nothing, listens on nothing, and shows no prompt on a Mac not chosen as exit", async () => {
    vi.useFakeTimers();
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);

    const changed = vi.fn();
    const confirm = vi.fn(async () => true);
    const hold = vi.fn();
    const helper = fakeHelper();
    const send = vi.fn();

    const service = await desktopBrowserExit({
      changed,
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      helperBinaryPath: app.helperBinaryPath,
      confirm,
      hold,
      helper,
      pollMs: 1,
    });

    expect(service).toBeDefined();
    expect(service!.enabled).toBe(false);
    expect(service!.removable).toBe(false);

    service!.connect("home-1", send, { owned: true, name: "Home" });
    await vi.advanceTimersByTimeAsync(120_000);
    await service!.control("home-1", {
      op: "target",
      sequence: 1,
      revision: 1,
      target: {
        active: true,
        browserId: "b",
        slot: 2,
        host: "h",
        peerPublicKey: Buffer.alloc(32, 2).toString("base64"),
        peerEndpoint: "93.184.216.34:51822",
        relayToken: null,
        relayTcpAddr: null,
        relayUdpAddr: null,
      },
    });
    await service!.control("home-1", { op: "remove", revision: 1 });
    await service!.suspend();
    service!.resume();
    await vi.advanceTimersByTimeAsync(60_000);
    await service!.disconnect("home-1");
    await service!.close();

    expect(confirm).not.toHaveBeenCalled();
    expect(helper).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(readdirSync(app.dataDirectory)).toEqual([]);
  });

  it("does not load or register SMAppService when the owner declines the confirmation prompt", async () => {
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);

    const changed = vi.fn();
    const confirm = vi.fn(async () => false);
    const hold = vi.fn();
    const helper = fakeHelper();
    const send = vi.fn();

    const service = await desktopBrowserExit({
      changed,
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      helperBinaryPath: app.helperBinaryPath,
      confirm,
      hold,
      helper,
      pollMs: 1,
    });

    service!.connect("home-1", send, { owned: true, name: "Tim's Computer" });
    const requestId = crypto.randomUUID();
    await service!.control("home-1", { op: "enable", requestId, revision: 1 });

    expect(confirm).toHaveBeenCalledExactlyOnceWith("Tim's Computer");
    expect(helper).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(readdirSync(app.dataDirectory)).toEqual([]);
    expect(send).toHaveBeenCalledExactlyOnceWith({ op: "declined", requestId });
    await service!.close();
  });

  it("returns undefined on unpackaged or unbundled installs without footprint, and keeps removal available on downgrade", async () => {
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);
    const confirm = vi.fn(async () => true);

    expect(
      await desktopBrowserExit({
        changed: vi.fn(),
        packaged: false,
        resources: app.resources,
        dataDirectory: app.dataDirectory,
        socketPath: app.socketPath,
        confirm,
        hold: vi.fn(),
      }),
    ).toBeUndefined();

    rmSync(join(app.resources, "home-exit", "service.node"));
    expect(
      await desktopBrowserExit({
        changed: vi.fn(),
        packaged: true,
        resources: app.resources,
        dataDirectory: app.dataDirectory,
        socketPath: app.socketPath,
        confirm,
        hold: vi.fn(),
      }),
    ).toBeUndefined();

    // Downgrade with an existing binding file: Remove stays available and works without service.node.
    writeFileSync(
      join(app.dataDirectory, "browser-exit.json"),
      JSON.stringify({
        desired: "chosen",
        home: "home-1",
        ownerId: crypto.randomUUID(),
        revision: 1,
      }),
    );
    const helper = fakeHelper();
    const send = vi.fn();
    const downgraded = await desktopBrowserExit({
      changed: vi.fn(),
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      confirm,
      hold: vi.fn(),
      helper,
      pollMs: 0,
    });
    expect(downgraded).toBeDefined();
    expect(downgraded!.canEnable).toBe(false);
    expect(downgraded!.removable).toBe(true);
    downgraded!.connect("home-1", send, { owned: true, name: "Home" });
    await downgraded!.forget();
    expect(helper).toHaveBeenCalledWith("key/remove", {});
    expect(send).toHaveBeenLastCalledWith({ op: "revoked", revision: 1 });
    await downgraded!.close();
  });

  it("unregisters the daemon if approved in System Settings but /v1/status readiness times out", async () => {
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);

    const actions: string[] = [];
    let state: "off" | "pending" | "approved" = "off";
    const sm = vi.fn((action: "enable" | "status" | "remove") => {
      actions.push(action);
      if (action === "enable") state = "approved";
      if (action === "remove") state = "off";
      return state;
    });

    const helper = vi.fn(async () => {
      throw new Error("helper_unavailable");
    }) as unknown as HelperCall & ReturnType<typeof vi.fn>;
    const send = vi.fn();

    const service = await desktopBrowserExit({
      changed: vi.fn(),
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      confirm: async () => true,
      hold: vi.fn(),
      helper,
      service: sm,
      pollMs: 0,
    });

    service!.connect("home-1", send, { owned: true, name: "Home" });
    const req = crypto.randomUUID();
    await service!.control("home-1", { op: "enable", requestId: req, revision: 1 });

    // Approved then failed readiness -> immediately unregistered, never orphaned!
    expect(actions).toContain("enable");
    expect(actions).toContain("remove");
    expect(state).toBe("off");
    expect(send).toHaveBeenLastCalledWith({ op: "declined", requestId: req });
    expect(readdirSync(app.dataDirectory)).toEqual([]);
    await service!.close();
  });

  it("coerces a corrupt binding file to off, reconciles at startup, and removes it cleanly", async () => {
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);
    writeFileSync(join(app.dataDirectory, "browser-exit.json"), "{broken json");

    let state: "off" | "pending" | "approved" = "approved";
    const sm = vi.fn((action: "enable" | "status" | "remove") => {
      if (action === "remove") state = "off";
      return state;
    });
    const helper = fakeHelper();
    const changed = vi.fn();

    const service = await desktopBrowserExit({
      changed,
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      confirm: vi.fn(async () => true),
      hold: vi.fn(),
      helper,
      service: sm,
      pollMs: 0,
    });

    expect(service).toBeDefined();
    await service!.reconcile();
    expect(helper).toHaveBeenCalledWith("key/remove", {});
    expect(state).toBe("off");
    expect(readdirSync(app.dataDirectory)).toEqual([]);
    expect(service!.removable).toBe(false);
    await service!.close();
  });

  it("restarts the running helper at startup when an app update ships a newer binary", async () => {
    const newBinary = Buffer.from("updated-helper-binary-v2");
    const newSha = createHash("sha256").update(newBinary).digest("hex");
    const app = createPackagedApp("not-a-macho-binary", newBinary);
    tempDirs.push(app.root);
    writeFileSync(
      join(app.dataDirectory, "browser-exit.json"),
      JSON.stringify({
        desired: "chosen",
        home: "home-1",
        ownerId: crypto.randomUUID(),
        revision: 1,
      }),
    );

    let runningSha = "0".repeat(64);
    const helper = vi.fn(async (op: string, body?: { restart?: boolean }) => {
      if (op === "status") {
        return {
          ...(fixtures.examples.find((e) => e.name === "status_tunnel_up")!.answer as Record<
            string,
            unknown
          >),
          binarySha256: runningSha,
        };
      }
      if (op === "stop" && body?.restart === true) {
        runningSha = newSha;
        return { v: 1, stopped: true, cleaned: true };
      }
      return { v: 1, stopped: true, cleaned: true };
    }) as unknown as HelperCall & ReturnType<typeof vi.fn>;

    const service = await desktopBrowserExit({
      changed: vi.fn(),
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      helperBinaryPath: app.helperBinaryPath,
      confirm: vi.fn(async () => true),
      hold: vi.fn(),
      helper,
      service: vi.fn(() => "approved" as const),
      pollMs: 0,
    });

    await service!.reconcile();
    expect(helper).toHaveBeenCalledWith("stop", { restart: true });
    expect(runningSha).toBe(newSha);
    await service!.close();
  });

  it("registers the daemon only after explicit enable and confirmation, and rolls back if System Settings stays pending", async () => {
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);

    const actions: string[] = [];
    let state: "off" | "pending" | "approved" = "off";
    const sm = vi.fn((action: "enable" | "status" | "remove") => {
      actions.push(action);
      if (action === "enable") state = "pending";
      if (action === "remove") state = "off";
      return state;
    });

    const changed = vi.fn();
    const confirm = vi.fn(async () => true);
    const hold = vi.fn();
    const helper = fakeHelper();
    const send = vi.fn();

    const service = await desktopBrowserExit({
      changed,
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      confirm,
      hold,
      helper,
      service: sm,
      pollMs: 0,
    });

    expect(actions).toEqual([]);

    service!.connect("home-1", send, { owned: true, name: "My Cloud Computer" });
    const firstReq = crypto.randomUUID();
    await service!.control("home-1", { op: "enable", requestId: firstReq, revision: 1 });
    expect(actions[0]).toBe("status");
    expect(actions[1]).toBe("enable");
    expect(actions).toContain("remove");
    expect(state).toBe("off");
    expect(helper).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith({ op: "declined", requestId: firstReq });

    actions.length = 0;
    sm.mockImplementation((action) => {
      actions.push(action);
      if (action === "enable") state = "approved";
      if (action === "remove") state = "off";
      return state;
    });
    const secondReq = crypto.randomUUID();
    await service!.control("home-1", { op: "enable", requestId: secondReq, revision: 1 });
    expect(actions).toEqual(["status", "enable"]);
    expect(service!.enabled).toBe(true);
    expect(service!.removable).toBe(true);
    expect(changed).toHaveBeenLastCalledWith(true);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "enrol", requestId: secondReq }),
    );
    expect(readdirSync(app.dataDirectory)).toEqual(["browser-exit.json"]);
    await service!.close();
  });

  it("stays completely inert for a second Mac user when another user's helper socket exists (wrong_owner)", async () => {
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);
    // Simulate User A's system-wide socket present while User B has no browser-exit.json.
    writeFileSync(app.socketPath, "");

    const helper = vi.fn(async () => {
      throw new HelperOwnerConflict("wrong_owner");
    }) as unknown as HelperCall & ReturnType<typeof vi.fn>;
    const changed = vi.fn();
    const confirm = vi.fn(async () => true);

    // Bundled build: User B stays inert (service.node with invalid Mach-O is never loaded, Remove hidden).
    const bundledUserB = await desktopBrowserExit({
      changed,
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      helperBinaryPath: app.helperBinaryPath,
      confirm,
      hold: vi.fn(),
      helper,
      pollMs: 0,
    });
    expect(bundledUserB).toBeDefined();
    expect(bundledUserB!.enabled).toBe(false);
    expect(bundledUserB!.removable).toBe(false);
    await bundledUserB!.reconcile();
    expect(helper).toHaveBeenCalledExactlyOnceWith("status");
    expect(changed).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(readdirSync(app.dataDirectory)).toEqual([]);
    await bundledUserB!.close();

    // Unbundled build: User B returns undefined (never gets a stuck Remove item).
    rmSync(join(app.resources, "home-exit", "service.node"));
    const unbundledUserB = await desktopBrowserExit({
      changed,
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      confirm,
      hold: vi.fn(),
      helper,
      pollMs: 0,
    });
    expect(unbundledUserB).toBeUndefined();

    // Unbound helper (e.g. User A mid-enrolment before POST /v1/key) is not provably ours: leave alone.
    const unboundHelper = fakeHelper();
    expect(
      await desktopBrowserExit({
        changed,
        packaged: true,
        resources: app.resources,
        dataDirectory: app.dataDirectory,
        socketPath: app.socketPath,
        confirm,
        hold: vi.fn(),
        helper: unboundHelper,
        pollMs: 0,
      }),
    ).toBeUndefined();
    expect(unboundHelper).toHaveBeenCalledExactlyOnceWith("status");
  });

  it("waits past launchd's 10s ThrottleInterval on update restart and never bounces SMAppService in the background", async () => {
    const newBinary = Buffer.from("updated-helper-binary-v3");
    const newSha = createHash("sha256").update(newBinary).digest("hex");
    const app = createPackagedApp("not-a-macho-binary", newBinary);
    tempDirs.push(app.root);
    writeFileSync(
      join(app.dataDirectory, "browser-exit.json"),
      JSON.stringify({
        desired: "chosen",
        home: "home-1",
        ownerId: crypto.randomUUID(),
        revision: 1,
      }),
    );

    // Simulate 45 polls (~11.25s at 250ms) offline while launchd ThrottleInterval elapses,
    // then the respawned helper answers with the new SHA-256.
    let statusPollsAfterRestart = 0;
    let restarted = false;
    const helper = vi.fn(async (op: string, body?: { restart?: boolean }) => {
      if (op === "stop" && body?.restart === true) {
        restarted = true;
        return { v: 1, stopped: true, cleaned: true };
      }
      if (op === "status") {
        if (!restarted) {
          return {
            ...(fixtures.examples.find((e) => e.name === "status_tunnel_up")!.answer as Record<
              string,
              unknown
            >),
            binarySha256: "0".repeat(64),
          };
        }
        statusPollsAfterRestart++;
        if (statusPollsAfterRestart < 45) throw new Error("helper_unavailable");
        return {
          ...(fixtures.examples.find((e) => e.name === "status_tunnel_up")!.answer as Record<
            string,
            unknown
          >),
          binarySha256: newSha,
        };
      }
      throw new Error("unexpected op: " + op);
    }) as unknown as HelperCall & ReturnType<typeof vi.fn>;

    const sm = vi.fn(() => "approved" as const);
    const service = await desktopBrowserExit({
      changed: vi.fn(),
      packaged: true,
      resources: app.resources,
      dataDirectory: app.dataDirectory,
      socketPath: app.socketPath,
      helperBinaryPath: app.helperBinaryPath,
      confirm: vi.fn(async () => true),
      hold: vi.fn(),
      helper,
      service: sm,
      pollMs: 0,
    });

    await service!.reconcile();
    expect(statusPollsAfterRestart).toBeGreaterThanOrEqual(45);
    expect(helper.mock.calls.filter(([op]) => op === "stop")).toHaveLength(1);
    expect(sm).not.toHaveBeenCalled();
    await service!.close();
  });
});
