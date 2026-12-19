import { lstat, mkdtemp, rm } from "node:fs/promises";
import { computerUseMaxTimeoutMs, type ComputerUseDataGrants } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppleDataHelper, type AppleDataHelperOptions } from "./apple-data-helper.js";
import { fakeAppleDataHelper } from "./apple-data-helper.test-support.js";
import { appleDataHelperBundleId, appleDataHelperRoot } from "./paths.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const granted: ComputerUseDataGrants = {
  automation: "granted",
  calendars: "granted",
  contacts: "granted",
  "full-disk-access": "granted",
  reminders: "granted",
};

async function setup(
  options: Partial<AppleDataHelperOptions> & {
    readonly installed?: boolean;
    readonly running?: boolean;
  } = {},
) {
  // A Unix socket path must stay under about a hundred bytes.
  const home = await mkdtemp("/tmp/osad-");
  cleanups.push(async () => rm(home, { force: true, recursive: true }));
  const { installed = true, running = true, ...client } = options;
  const helper = await fakeAppleDataHelper(home, { installed, running });
  cleanups.push(async () => helper.stop());
  const log = vi.fn((_event: string, _fields?: Readonly<Record<string, string>>) => undefined);
  const appleData = new AppleDataHelper({
    bundledAppPath: () => helper.bundledAppPath,
    development: true,
    enabled: true,
    homeDirectory: home,
    log,
    run: helper.run,
    ...client,
  });
  cleanups.push(async () => appleData.stop());
  const deadline = () => ({ deadline: Date.now() + 10_000 });
  return {
    appleData,
    deadline,
    helper,
    home,
    launches: () => helper.commands.filter((command) => command === "/usr/bin/open").length,
    log,
    ping: async () =>
      await appleData.request(
        "plugins.mcp",
        { message: { id: 1, jsonrpc: "2.0", method: "ping" }, pluginId: "apple-contacts" },
        deadline(),
      ),
  };
}

it("is its own app to macOS, and a development build is another", () => {
  expect(appleDataHelperBundleId(false)).toBe("com.opensteer.data");
  expect(appleDataHelperBundleId(true)).toBe("com.opensteer.data.dev");
  expect(appleDataHelperRoot(false, "/Users/ada")).toBe(
    "/Users/ada/Library/Application Support/Opensteer/Apple Data",
  );
  expect(appleDataHelperRoot(true, "/Users/ada")).not.toBe(
    appleDataHelperRoot(false, "/Users/ada"),
  );
});

// Installing and starting a helper takes the macOS-only lifecycle lock
// (`O_EXLOCK`), which no other platform has; macOS CI runs these.
describe.skipIf(process.platform !== "darwin")("Opensteer Apple Data", () => {
  it("installs and launches itself once for the first real request", async () => {
    const f = await setup({ installed: false, running: false });
    f.helper.state.answer = (method, params) => ({ result: { method, params } });
    expect(await f.ping()).toMatchObject({ method: "plugins.mcp" });
    await f.ping();
    expect((await lstat(f.helper.installedAppPath)).isDirectory()).toBe(true);
    expect((await lstat(appleDataHelperRoot(true, f.home))).mode & 0o777).toBe(0o700);
    expect(f.helper.commands.filter((command) => command === "/usr/bin/ditto")).toHaveLength(1);
    expect(f.launches()).toBe(1);
    expect(f.helper.accepted()).toBe(1);
  });

  it("shares one launch between requests that arrive together", async () => {
    const f = await setup({ running: false });
    await Promise.all([f.ping(), f.ping(), f.ping()]);
    expect(f.launches()).toBe(1);
    expect(f.helper.accepted()).toBe(1);
  });

  it("reads readiness on a Mac that was never asked without installing or launching it", async () => {
    const f = await setup({ installed: false, running: false });
    await expect(f.appleData.readinessDataGrants(f.deadline())).resolves.toEqual({
      automation: "requestable",
      calendars: "requestable",
      contacts: "requestable",
      "full-disk-access": "denied",
      reminders: "requestable",
    });
    expect(f.helper.commands).toEqual([]);
    expect(f.helper.frames).toEqual([]);
  });

  it.each(["a grant may have changed", "a task waits on one"])(
    "answers readiness from the last report once idle, until %s",
    async (reason) => {
      const f = await setup({ idleDisconnectMs: 30 });
      await expect(f.appleData.readinessDataGrants(f.deadline())).resolves.toMatchObject({
        "full-disk-access": "denied",
      });
      await vi.waitFor(() => expect(f.helper.connections()).toBe(0));
      // Full Disk Access restarts the helper, so it has quit by the time the person is back.
      await f.helper.stop();
      f.helper.state.grants = granted;
      await expect(f.appleData.readinessDataGrants(f.deadline())).resolves.toMatchObject({
        "full-disk-access": "denied",
      });
      expect(f.launches()).toBe(0);

      const fresh = reason === "a task waits on one";
      if (!fresh) f.appleData.forgetGrants();
      await expect(f.appleData.readinessDataGrants({ ...f.deadline(), fresh })).resolves.toEqual(
        granted,
      );
      expect(f.launches()).toBe(1);
    },
  );

  it("asks macOS for one grant with the longest deadline the helper takes", async () => {
    const f = await setup({ now: () => 1_000 });
    f.helper.state.grants = granted;
    await expect(f.appleData.requestDataGrant("contacts")).resolves.toEqual(granted);
    expect(f.helper.frames).toEqual([
      expect.objectContaining({
        method: "data.request",
        params: { grant: "contacts" },
        timeoutMs: computerUseMaxTimeoutMs,
      }),
    ]);
  });

  it("keeps a connection with work under way, however long it is idle", async () => {
    const f = await setup({ idleDisconnectMs: 20 });
    f.helper.state.answer = () => "never answers";
    // Read when the call gives up, which is long after the idle time has passed.
    const connections = await f.appleData
      .request(
        "plugins.mcp",
        { message: { id: 1, jsonrpc: "2.0", method: "tools/list" }, pluginId: "apple-contacts" },
        { deadline: Date.now() + 200 },
      )
      .then(
        () => null,
        () => f.helper.connections(),
      );
    expect(f.helper.frames).toHaveLength(1);
    expect(connections).toBe(1);
  });

  it("carries the helper's own refusal", async () => {
    const f = await setup();
    f.helper.state.answer = () => ({
      error: { code: "permission-required", message: "Needs Contacts." },
    });
    await expect(f.ping()).rejects.toMatchObject({
      code: "permission-required",
      message: "Needs Contacts.",
    });
  });

  it("reports a lost change as possibly made, a lost read as failed, and then goes on", async () => {
    const f = await setup();
    f.helper.state.answer = () => "quits";
    const call = (name: string) =>
      f.appleData.request(
        "plugins.mcp",
        {
          message: { id: 1, jsonrpc: "2.0", method: "tools/call", params: { arguments: {}, name } },
          pluginId: "apple-reminders",
        },
        f.deadline(),
      );
    await expect(call("create_reminder")).rejects.toMatchObject({ code: "outcome-unknown" });
    await expect(f.ping()).rejects.toMatchObject({ code: "failed" });
    f.helper.state.answer = () => ({ result: { message: null } });
    await expect(f.ping()).resolves.toEqual({ message: null });
  });

  describe("a plugin call stopped", () => {
    const send = {
      message: {
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { text: "hi" }, name: "send_message" },
      },
      pluginId: "apple-messages",
    };
    /** A helper that holds every call, and answers a stop as `stopped` says. */
    const holding = async (stopped: boolean | "quits") => {
      const f = await setup();
      f.helper.state.answer = (method) =>
        method !== "plugins.cancel"
          ? "never answers"
          : stopped === "quits"
            ? "quits"
            : { result: { stopped } };
      return f;
    };
    /** A call whose answer the test may leave unread: tearing down loses it. */
    const start = (f: Awaited<ReturnType<typeof setup>>, signal?: AbortSignal) => {
      const call = f.appleData.pluginCall(send, { ...f.deadline(), ...(signal ? { signal } : {}) });
      call.answer.catch(() => undefined);
      return call;
    };
    const written = async (f: Awaited<ReturnType<typeof setup>>) =>
      await vi.waitFor(() => {
        const frame = f.helper.frames.find(({ method }) => method === "plugins.mcp");
        if (!frame) throw new Error("not written");
        return frame.id;
      });

    it("asks the helper to stop it, by the id it was written with", async () => {
      const f = await holding(true);
      const call = start(f);
      const id = await written(f);
      expect(await call.stop()).toBe(true);
      expect(f.helper.params("plugins.cancel")).toEqual([{ requestId: id }]);
    });

    it("says so when the helper's change was under way", async () => {
      const f = await holding(false);
      const call = start(f);
      await written(f);
      expect(await call.stop()).toBe(false);
    });

    it("cannot vouch for it once the helper is gone", async () => {
      const f = await holding("quits");
      const call = start(f);
      await written(f);
      expect(await call.stop()).toBe(false);
      await expect(call.answer).rejects.toMatchObject({ code: "outcome-unknown" });
      expect(await call.stop()).toBe(false);
    });

    it("never writes one stopped before it was sent", async () => {
      const f = await setup({ running: false });
      const call = start(f);
      expect(await call.stop()).toBe(true);
      await expect(call.answer).rejects.toMatchObject({ code: "failed" });
      expect(f.helper.methods()).toEqual([]);
    });

    it("asks nothing of one the helper already answered", async () => {
      const f = await setup();
      f.helper.state.answer = () => ({ result: { message: null } });
      const call = start(f);
      await call.answer;
      expect(await call.stop()).toBe(true);
      expect(f.helper.methods()).toEqual(["plugins.mcp"]);
    });

    it("stops it when its signal aborts", async () => {
      const f = await holding(true);
      const abort = new AbortController();
      start(f, abort.signal);
      const id = await written(f);
      abort.abort();
      await vi.waitFor(() =>
        expect(f.helper.params("plugins.cancel")).toEqual([{ requestId: id }]),
      );
    });
  });

  it("sends nothing for a request whose time has passed", async () => {
    const f = await setup({ installed: false, running: false });
    await expect(
      f.appleData.request("data.status", {}, { deadline: Date.now() - 1 }),
    ).rejects.toMatchObject({ code: "failed" });
    expect(f.helper.commands).toEqual([]);
  });

  it("says which side to update when the two do not speak the same protocol", async () => {
    const f = await setup();
    f.helper.state.protocolVersion = 99;
    await expect(f.ping()).rejects.toMatchObject({ code: "incompatible-version" });
    expect(f.helper.frames).toEqual([]);
  });

  it("connects to nothing another Opensteer put in place after the version was read", async () => {
    const home = { replaced: false };
    const f: Awaited<ReturnType<typeof setup>> = await setup({
      run: async (file, arguments_) => {
        const output = await f.helper.run(file, arguments_);
        // Beta replaces the helper between the install check and the launch, which is where
        // the installed bundle's signature is checked for the second time.
        const checked = f.helper.commands.filter((command) => command === "/usr/bin/codesign");
        if (checked.length > 4 && !home.replaced) {
          home.replaced = true;
          f.helper.state.protocolVersion = 99;
        }
        return output;
      },
    });
    await expect(f.ping()).rejects.toMatchObject({
      code: "incompatible-version",
      message: "Update Opensteer to use this Mac's apps.",
    });
    expect(home.replaced).toBe(true);
    expect(f.helper.accepted()).toBe(0);
  });

  it("runs nothing in a launch that runs no helpers", async () => {
    const f = await setup({ enabled: false, installed: false, running: false });
    await expect(f.ping()).rejects.toMatchObject({ code: "unsupported" });
    await expect(f.appleData.dataGrants()).rejects.toMatchObject({ code: "unsupported" });
    await expect(f.appleData.readinessDataGrants(f.deadline())).rejects.toMatchObject({
      code: "unsupported",
    });
    await f.appleData.stop();
    expect(f.helper.commands).toEqual([]);
  });

  it.each([
    ["exits", "exiting"],
    ["stays", "staying"],
    ["never answers", "unanswered"],
  ] as const)("asks the helper it used to quit with this app: %s", async (exit, outcome) => {
    const f = await setup({ exitTimeoutMs: 200 });
    await f.ping();
    f.helper.state.exit = exit;
    await f.appleData.stop();
    expect(f.log).toHaveBeenCalledWith("desktop.apple-data.helper-exit", { outcome });
    await expect(f.ping()).rejects.toMatchObject({ code: "failed" });
  });

  it("launches nothing to ask it to quit", async () => {
    const unused = await setup();
    await unused.appleData.stop();
    expect(unused.helper.frames).toEqual([]);
    expect(unused.log).not.toHaveBeenCalled();

    const quit = await setup({ idleDisconnectMs: 20 });
    await quit.ping();
    await vi.waitFor(() => expect(quit.helper.connections()).toBe(0));
    await quit.helper.stop();
    await quit.appleData.stop();
    expect(quit.log).toHaveBeenCalledWith("desktop.apple-data.helper-exit", {
      outcome: "not-running",
    });
    expect(quit.launches()).toBe(0);
  });
});
