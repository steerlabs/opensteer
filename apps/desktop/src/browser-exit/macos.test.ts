import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixtures from "./fixtures/v1.json" with { type: "json" };
import { desktopBrowserExit } from "./macos.js";
import type { HelperCall } from "./helper.js";

const isMac = process.platform === "darwin";

function createPackagedApp(addonSource: string) {
  const root = mkdtempSync(join(tmpdir(), "home-exit-macos-"));
  const resources = join(root, "Resources");
  const dataDirectory = join(root, "data");
  mkdirSync(join(resources, "home-exit"), { recursive: true });
  mkdirSync(dataDirectory, { recursive: true });
  // Node loads a JS file as a CJS module when required by path; here we use a
  // `.node`-free path? No: createRequire requires `.node` as a native addon via
  // dlopen, so we also verify the real `existsSync(service.node)` path never
  // invokes dlopen/require unless consent is explicitly granted.
  writeFileSync(join(resources, "home-exit", "service.node"), addonSource);
  return { root, resources, dataDirectory };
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
    // Invalid Mach-O bytes at service.node: if desktopBrowserExit ever tried to
    // require/dlopen the native SMAppService bridge without consent, Node would
    // throw immediately.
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
      confirm,
      hold,
      helper,
      pollMs: 1,
    });

    expect(service).toBeDefined();
    expect(service!.enabled).toBe(false);

    // Connect a Home, sit idle, receive unsolicited non-enable messages, sleep, wake, disconnect, close.
    service!.connect("home-1", send);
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
        peerEndpoint: "203.0.113.9:51822",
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

    // Nothing started, nothing loaded, nothing listened or dialed, no prompt, no persisted state.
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
      confirm,
      hold,
      helper,
      pollMs: 1,
    });

    service!.connect("home-1", send);
    const requestId = crypto.randomUUID();
    await service!.control("home-1", { op: "enable", requestId, revision: 1 });

    expect(confirm).toHaveBeenCalledOnce();
    // Native SMAppService bridge was never loaded, helper never touched, binding never saved.
    expect(helper).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(readdirSync(app.dataDirectory)).toEqual([]);
    expect(send).toHaveBeenCalledExactlyOnceWith({ op: "declined", requestId });
    await service!.close();
  });

  it("returns undefined on unpackaged or unbundled installs without touching disk or prompts", async () => {
    const app = createPackagedApp("not-a-macho-binary");
    tempDirs.push(app.root);
    const confirm = vi.fn(async () => true);

    expect(
      await desktopBrowserExit({
        changed: vi.fn(),
        packaged: false,
        resources: app.resources,
        dataDirectory: app.dataDirectory,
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
        confirm,
        hold: vi.fn(),
      }),
    ).toBeUndefined();

    expect(confirm).not.toHaveBeenCalled();
    expect(readdirSync(app.dataDirectory)).toEqual([]);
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
      confirm,
      hold,
      helper,
      service: sm,
      pollMs: 0,
    });

    // Before enable: SMAppService was never touched.
    expect(actions).toEqual([]);

    // First try: owner confirms dialog, but never approves in System Settings -> rolls back with remove.
    service!.connect("home-1", send);
    const firstReq = crypto.randomUUID();
    await service!.control("home-1", { op: "enable", requestId: firstReq, revision: 1 });
    expect(actions[0]).toBe("status");
    expect(actions[1]).toBe("enable");
    expect(actions.at(-1)).toBe("remove");
    expect(helper).not.toHaveBeenCalled();
    expect(send).toHaveBeenLastCalledWith({ op: "declined", requestId: firstReq });

    // Second try: owner approves in System Settings -> daemon starts, key enrolled, binding saved.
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
    expect(changed).toHaveBeenLastCalledWith(true);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ op: "enrol", requestId: secondReq }),
    );
    expect(readdirSync(app.dataDirectory)).toEqual(["browser-exit.json"]);
    await service!.close();
  });
});
