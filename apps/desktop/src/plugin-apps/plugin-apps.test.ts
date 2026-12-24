import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import type { MacPluginPermissions } from "@opensteer/core";
import type { MacAppLaunch } from "@opensteer/integration-core/local-mcp";
import {
  LengthPrefixedJsonReader,
  encodeLengthPrefixedJson,
} from "@opensteer/shared/lengthPrefixedJson";
import { zipSync, type Zippable } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginApps, type PluginAppsOptions } from "./plugin-apps.js";

const calendar = "com.opensteer.plugin.apple-calendar-dev";
const messagesId = "com.opensteer.plugin.apple-messages-dev";
const name = "Opensteer Calendar";
const day = 24 * 60 * 60_000;
const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One version of a plugin's app as the catalog has it, and as macOS reads it. */
function release(
  build: number,
  options: {
    readonly bundleId?: string;
    readonly claims?: readonly string[];
    readonly files?: Zippable;
  } = {},
) {
  const plist = JSON.stringify({ CFBundleVersion: String(build), LSMinimumSystemVersion: "14.0" });
  const bytes = zipSync(
    options.files ?? {
      [`${name}.app/Contents/Info.plist`]: Buffer.from(plist),
      [`${name}.app/Contents/MacOS/${name}`]: Buffer.from(`program ${build}`),
    },
  );
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const launch: MacAppLaunch = {
    build,
    bundleId: options.bundleId ?? calendar,
    name,
    sha256,
    size: bytes.byteLength,
    type: "mac-app",
    url: `http://127.0.0.1:4000/${sha256}.zip`,
  };
  return { bytes, claims: options.claims ?? [], launch };
}

/** This Mac: its tools, the catalog, and whatever app `open` starts. */
async function mac(overrides: Partial<PluginAppsOptions> = {}, bundleId = calendar) {
  // Short: a Unix socket's path has 104 bytes.
  const home = await mkdtemp("/private/tmp/ospa-");
  cleanups.push(() => rm(home, { force: true, recursive: true }));
  const folder = path.join(home, "Library", "Application Support", "Opensteer", "Plugins");
  const bundle = path.join(folder, bundleId, `${name}.app`);
  const homesFile = path.join(folder, bundleId, "homes.json");
  const socketPath = path.join(folder, `${bundleId.split(".").at(-1)}.sock`);
  const catalog = new Map<string, ReturnType<typeof release>>();
  const events: string[] = [];
  const state = {
    /** What macOS allows a process started from now on. */
    allowed: { calendars: "granted" } as MacPluginPermissions,
    /** macOS's question, while the person has not answered it. */
    asking: null as Promise<unknown> | null,
    identifier: bundleId,
    /** Any other program ends as soon as it is started. */
    startsOnly: null as string | null,
    /** How often macOS refuses to open the app from now on: its last process is just going. */
    refusesToOpen: 0,
    /** What a process that was started still waits for before it answers anybody. */
    starting: null as Promise<unknown> | null,
    /** macOS forgets nothing it is asked to. */
    keepsGrants: false,
    runtime: true,
    trusted: true,
    downloads: 0,
  };
  let verified = async (): Promise<void> => undefined;
  let running: {
    readonly ended: Promise<void>;
    readonly program: string;
    readonly quit: () => Promise<void>;
  } | null = null;

  const start = async (): Promise<void> => {
    if (running) return;
    const program = await readFile(path.join(bundle, "Contents", "MacOS", name), "utf8");
    if (state.startsOnly !== null && program !== state.startsOnly) return;
    const allowed = state.allowed;
    const sockets = new Set<Socket>();
    const server: Server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      const reader = new LengthPrefixedJsonReader(1_000_000);
      socket.on("data", (chunk: Buffer) => {
        for (const frame of reader.push(chunk)) {
          const { method } = frame as { readonly method: string };
          events.push(method);
          const answer = () =>
            socket.write(
              encodeLengthPrefixedJson(
                { id: 1, jsonrpc: "2.0", result: { permissions: allowed, program } },
                1_000_000,
              ),
            );
          if (method === "opensteer/quit") void quit();
          else if (method === "opensteer/permissions/request" && state.asking)
            void state.asking.then(answer);
          else answer();
        }
      });
    });
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    const quit = async (): Promise<void> => {
      running = null;
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      end();
    };
    running = { ended, program, quit };
    await state.starting;
    await rm(socketPath, { force: true });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(quit);
  };

  /** How many `open -W` still wait for the app to end. */
  let waiting = 0;
  const run = vi.fn<NonNullable<PluginAppsOptions["run"]>>(async (file, args, signal) => {
    const target = args.at(-1) ?? "";
    if (file === "/usr/bin/open") {
      events.push("open");
      if (state.refusesToOpen > 0) {
        state.refusesToOpen -= 1;
        throw new Error("The application cannot be opened.");
      }
      const stopped = new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve());
      });
      waiting += 1;
      await start();
      await Promise.race([running?.ended, stopped]);
      waiting -= 1;
      return "";
    }
    if (file === "/usr/bin/tccutil") {
      events.push(["tccutil", ...args].join(" "));
      if (!existsSync(bundle)) throw new Error("No such bundle identifier");
      if (state.keepsGrants) throw new Error("Failed to reset");
      return "";
    }
    if (args[0] === "--verify") await verified();
    if (file === "/usr/bin/plutil") return await readFile(target, "utf8");
    if (args.includes("--entitlements")) {
      const program = await readFile(path.join(target, "Contents", "MacOS", name), "utf8");
      const claims =
        [...catalog.values()].find(({ launch }) => program === `program ${launch.build}`)?.claims ??
        [];
      const claimed = claims.map((claim) => `<key>${claim}</key><true/>`).join("");
      const plist = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>${claimed}</dict></plist>`;
      return `${claimed ? plist : ""}Executable=${target}/Contents/MacOS/${name}\n`;
    }
    return [
      `Identifier=${state.identifier}`,
      `CodeDirectory v=20500 flags=0x10002(adhoc${state.runtime ? ",runtime" : ""}) hashes=1`,
      "Signature=adhoc",
      "CDHash=1234",
    ].join("\n");
  });
  const guard = {
    quit: vi.fn(async (_bundleId: string) => {
      events.push("quit");
      await running?.quit();
    }),
    verifyPeer: vi.fn(async ({ build }: { readonly build: number }) => {
      if (!state.trusted) throw new Error("not Opensteer's");
      if (
        running &&
        /^program \d+$/u.test(running.program) &&
        running.program !== `program ${build}`
      )
        throw new Error("another build");
    }),
  };
  const fetch = vi.fn(async (url: string) => {
    state.downloads += 1;
    const found = [...catalog.values()].find(({ launch }) => launch.url === url);
    return found ? new Response(new Uint8Array(found.bytes)) : new Response(null, { status: 404 });
  });
  const permissionsChanged = vi.fn();
  const takeOver = vi.fn(async (): Promise<void> => undefined);
  const options: PluginAppsOptions = {
    development: true,
    enabled: true,
    instance: "Stable",
    fetch,
    guard,
    homeDirectory: home,
    permissionsChanged,
    run,
    systemVersion: "26.1",
    takeOver,
    teamId: null,
    ...overrides,
  };
  const apps = new PluginApps(options);
  cleanups.push(() => apps.stop());
  /** What one Home's Runner reaches; the only one here, unless a test names another. */
  const { open, prepare, remove } = apps.for("dep_one");
  return {
    apps,
    open,
    prepare,
    remove,
    options,
    bundle,
    events,
    fetch,
    folder,
    guard,
    home,
    permissionsChanged,
    publish: (version: ReturnType<typeof release>) => {
      catalog.set(version.launch.sha256, version);
      return version.launch;
    },
    /** Which version answers on the connection. */
    program: async (socket: Socket) =>
      await new Promise<string>((resolve) => {
        const reader = new LengthPrefixedJsonReader(1_000_000);
        socket.on("data", (chunk: Buffer) => {
          for (const frame of reader.push(chunk)) {
            resolve((frame as { result: { program: string } }).result.program);
            socket.destroy();
          }
        });
        socket.write(encodeLengthPrefixedJson({ id: 1, method: "tools/list" }, 1_000));
      }),
    socketPath,
    start,
    state,
    /** Writes that every Home last used the app then, as it was on a clock `ms` from now. */
    lastUsed: async (ms: number) => {
      const homes = JSON.parse(await readFile(homesFile, "utf8")) as Record<string, object>;
      const at = Date.now() + ms;
      const moved = Object.entries(homes).map(([each, version]) => [each, { ...version, at }]);
      await writeFile(homesFile, JSON.stringify(Object.fromEntries(moved)));
    },
    /** When each Home last used the app, as it is written. */
    uses: async () => {
      const homes = JSON.parse(await readFile(homesFile, "utf8")) as Record<string, { at: number }>;
      return Object.values(homes).map(({ at }) => at);
    },
    takeOver,
    waiting: () => waiting,
    /** Runs as macOS is asked about the signature of what was downloaded. */
    whenVerified: (work: () => Promise<void>) => {
      verified = work;
    },
  };
}

// The lifecycle lock is one only macOS has.
describe.skipIf(process.platform !== "darwin")("PluginApps", () => {
  it("installs exactly the app a session names, and starts it only then", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    expect(h.events).toEqual([]);
    const [first, second] = await Promise.all([h.open({ launch }), h.open({ launch })]);
    expect(await h.program(first)).toBe("program 1");
    expect(await h.program(second)).toBe("program 1");
    // Two sessions at once: one download, one process.
    expect(h.state.downloads).toBe(1);
    expect(h.events.filter((event) => event === "open")).toHaveLength(1);
    expect(h.guard.verifyPeer).toHaveBeenCalledTimes(2);
    expect(h.fetch.mock.calls[0]).toEqual([
      launch.url,
      expect.objectContaining({ credentials: "omit", redirect: "error" }),
    ]);
    expect((await stat(h.folder)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(h.folder, calendar))).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(h.bundle, "Contents", "MacOS", name))).mode & 0o111).toBe(0o111);
    expect((await readdir(h.folder)).filter((entry) => entry.startsWith(".staging"))).toEqual([]);
    // Only Messages could answer beside what served it before.
    expect(h.takeOver).not.toHaveBeenCalled();
  });

  it("starts no Messages while an earlier helper may still answer", async () => {
    const h = await mac();
    const { launch } = release(1);
    const messages = { ...launch, bundleId: messagesId };
    for (const open of [{ launch: messages }, { channel: "imessage" as const, launch: messages }]) {
      h.takeOver.mockRejectedValueOnce(new Error("busy"));
      await expect(h.open(open)).rejects.toThrow("An earlier Opensteer is still using");
    }
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
  });

  it("updates and rolls back by the digest alone, once the old copy has quit", async () => {
    const h = await mac();
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    // Another Opensteer is downloading here now, and one was ended doing so yesterday.
    const [now, yesterday] = ["now", "yesterday"].map((id) =>
      path.join(h.folder, `.staging-${id}`),
    );
    await mkdir(now!, { recursive: true });
    await mkdir(yesterday!);
    await utimes(yesterday!, 1_000, 1_000);
    for (const [launch, program] of [
      [one, "program 1"],
      [two, "program 2"],
      [one, "program 1"],
    ] as const)
      expect(await h.program(await h.open({ launch }))).toBe(program);
    // The way back needs no download: what a version replaced stays here.
    expect(h.state.downloads).toBe(2);
    expect([existsSync(now!), existsSync(yesterday!)]).toEqual([true, false]);
    // Before each start, whoever ran was asked to go.
    expect(h.events.filter((event) => event !== "tools/list")).toEqual([
      "quit",
      "open",
      "quit",
      "open",
      "quit",
      "open",
    ]);
  });

  it("keeps the working copy when the next one is not what it should be, or the old is busy", async () => {
    const h = await mac();
    const good = h.publish(release(1));
    await h.program(await h.open({ launch: good }));
    const refused = async (launch: MacAppLaunch, message: string | RegExp) => {
      await expect(h.open({ launch })).rejects.toThrow(message);
      expect(await h.program(await h.open({ launch: good }))).toBe("program 1");
    };
    const next = release(2);
    // Another archive under that name, then one that is larger than it said.
    h.publish({ ...release(3), launch: next.launch });
    await refused(next.launch, "could not be downloaded");
    h.publish({ ...next, launch: { ...next.launch, size: 10 } });
    await refused({ ...next.launch, size: 10 }, "could not be downloaded");
    await refused(
      h.publish(release(4, { claims: ["com.apple.security.cs.allow-jit"] })),
      "is not Opensteer’s",
    );
    h.state.runtime = false;
    await refused(h.publish(release(5)), "is not Opensteer’s");
    h.state.runtime = true;
    h.state.identifier = "com.opensteer.plugin.apple-contacts-dev";
    await refused(h.publish(release(6)), "is not Opensteer’s");
    h.state.identifier = calendar;
    // The catalog says one build, the app another.
    const mislabelled = release(7);
    await refused(
      h.publish({ ...mislabelled, launch: { ...mislabelled.launch, build: 8 } }),
      "is not Opensteer’s",
    );
    h.guard.quit.mockRejectedValueOnce(new Error("busy"));
    await refused(h.publish(next), `${name} is finishing something`);
    expect((await readdir(h.folder)).filter((entry) => entry.startsWith(".staging"))).toEqual([]);
    // Offline, what is here goes on working.
    h.fetch.mockRejectedValue(new Error("offline"));
    await refused(release(9).launch, "Check its connection");
  });

  it("downloads and checks the next version beside the one that answers, which it leaves alone", async () => {
    const h = await mac();
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    const running = await h.open({ launch: one });
    const archives = async () =>
      (await readdir(path.join(h.folder, calendar))).filter((entry) => entry.endsWith(".zip"));
    h.events.length = 0;

    // Another archive under that name, and one that is not signed as it should be.
    const other = release(3);
    h.publish({ ...release(4), launch: other.launch });
    await expect(h.prepare(other.launch)).rejects.toThrow("could not be downloaded");
    h.state.identifier = "com.opensteer.plugin.apple-contacts-dev";
    await expect(h.prepare(h.publish(release(5)))).rejects.toThrow("is not Opensteer’s");
    h.state.identifier = calendar;
    expect(await archives()).toEqual([`${one.sha256}.zip`]);

    await h.prepare(two);
    await h.prepare(one);
    expect((await archives()).toSorted()).toEqual(
      [`${one.sha256}.zip`, `${two.sha256}.zip`].toSorted(),
    );
    expect((await readdir(h.folder)).filter((entry) => entry.startsWith(".staging"))).toEqual([]);
    // Nothing of the running one was stopped, started or asked.
    expect(h.events).toEqual([]);
    expect(await h.program(running)).toBe("program 1");

    // From here on it needs no network, also to go back from one that does not start.
    h.fetch.mockRejectedValue(new Error("offline"));
    expect(await h.program(await h.open({ launch: two }))).toBe("program 2");
    await h.guard.quit(calendar);
    h.state.startsOnly = "program 1";
    await expect(h.open({ launch: two })).rejects.toThrow("did not start");
    expect(await h.program(await h.open({ launch: one }))).toBe("program 1");
  });

  it("keeps nothing it prepared for a plugin that left meanwhile", async () => {
    const h = await mac();
    await h.program(await h.open({ launch: h.publish(release(1)) }));
    const next = h.publish(release(2));
    const downloading = Promise.withResolvers<void>();
    const download = Promise.withResolvers<void>();
    const fetched = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementationOnce(async (url) => {
      downloading.resolve();
      await download.promise;
      return await fetched(url);
    });
    const prepared = h.prepare(next);
    await downloading.promise;
    await h.remove(calendar);
    download.resolve();
    await prepared;
    expect(await readdir(h.folder)).toEqual(["apple-calendar-dev.lock"]);
  });

  it("unpacks nothing outside the one bundle, and never makes a link", async () => {
    const h = await mac();
    const program = Buffer.from("program");
    for (const file of [
      "../escaped",
      `${name}.app/../../escaped`,
      `/tmp/escaped`,
      `${name}.app//escaped`,
      `Other.app/Contents/MacOS/x`,
      `${name}.app/..\\escaped`,
    ]) {
      const launch = h.publish(release(1, { files: { [file]: program } }));
      await expect(h.open({ launch })).rejects.toThrow("is not Opensteer’s");
    }
    expect(await readdir(h.folder, { recursive: true })).toEqual([
      "apple-calendar-dev.lock",
      calendar,
    ]);
    expect(await readdir(h.home)).toEqual(["Library"]);
  });

  it("fetches only from the catalog, and never runs the other kind of build", async () => {
    const development = await mac();
    const { launch } = release(1);
    const forRelease = { ...launch, bundleId: "com.opensteer.plugin.apple-calendar" };
    await expect(development.open({ launch: forRelease })).rejects.toThrow("for development");
    for (const url of [
      "https://example.com/a.zip",
      `https://catalog.opensteer.com/other/${launch.sha256}.zip`,
      `https://catalog.opensteer.com/blobs/${"0".repeat(64)}.zip`,
      `https://me@catalog.opensteer.com/blobs/${launch.sha256}.zip`,
    ])
      await expect(development.open({ launch: { ...launch, url } })).rejects.toThrow(
        "not from the Opensteer catalog",
      );
    const released = await mac({ development: false, teamId: "TEAM" });
    await expect(released.open({ launch })).rejects.toThrow("is a development build");
    await expect(released.open({ launch: { ...forRelease, url: launch.url } })).rejects.toThrow(
      "not from the Opensteer catalog",
    );
    expect(development.fetch).not.toHaveBeenCalled();
    expect(released.fetch).not.toHaveBeenCalled();
  });

  it("puts the app back once when what answers is not Opensteer's", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    await writeFile(path.join(h.bundle, "Contents", "MacOS", name), "something else");
    h.guard.verifyPeer.mockRejectedValueOnce(new Error("not Opensteer's"));
    expect(await h.program(await h.open({ launch }))).toBe("program 1");
    // From the archive kept here, for as long as it is the one that was named.
    expect(h.state.downloads).toBe(1);
    await writeFile(path.join(h.folder, calendar, `${launch.sha256}.zip`), "something else");
    h.state.trusted = false;
    await expect(h.open({ launch })).rejects.toThrow("was changed on this Mac");
    expect(h.state.downloads).toBe(2);
  });

  it("puts the app back once when what is there no longer starts", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    await h.guard.quit(calendar);
    h.state.startsOnly = "program 1";
    await writeFile(path.join(h.bundle, "Contents", "MacOS", name), "something else");
    expect(await h.program(await h.open({ launch }))).toBe("program 1");
    expect(h.state.downloads).toBe(1);
  });

  it("goes back from a version that ends as it starts at once, after trying it once", async () => {
    const h = await mac();
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    await h.program(await h.open({ launch: one }));
    await h.prepare(two);
    h.state.startsOnly = "program 1";
    h.events.length = 0;
    await expect(h.open({ launch: two })).rejects.toThrow("did not start");
    expect(await h.program(await h.open({ launch: one }))).toBe("program 1");
    expect(h.events).toEqual(["quit", "open", "quit", "open", "tools/list"]);
    expect(h.state.downloads).toBe(2);
  });

  it("gives an app that is slow to start its time, and starts it no second time", async () => {
    const h = await mac();
    const ready = Promise.withResolvers<void>();
    h.state.starting = ready.promise;
    const opening = h.open({ launch: h.publish(release(1)) });
    const opens = () => h.events.filter((event) => event === "open").length;
    await vi.waitFor(() => expect(opens()).toBe(1));
    ready.resolve();
    expect(await h.program(await opening)).toBe("program 1");
    expect(opens()).toBe(1);
    // Nothing goes on waiting for it to end.
    await vi.waitFor(() => expect(h.waiting()).toBe(0));
  });

  it("asks macOS again when it opens nothing, as an app's last process is just going", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    h.state.refusesToOpen = 2;
    expect(await h.program(await h.open({ launch }))).toBe("program 1");
    expect(h.events).toEqual(["quit", "open", "open", "open", "tools/list"]);
    expect(h.state.downloads).toBe(1);
  });

  it("does not take an earlier build that still runs for the one that is asked for", async () => {
    const h = await mac();
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    await h.program(await h.open({ launch: one }));
    // The new one was put in place, and nobody ended the old one.
    await writeFile(path.join(h.bundle, "Contents", "MacOS", name), "program 2");
    const record = path.join(h.folder, calendar, "installed.json");
    await writeFile(record, JSON.stringify({ build: 2, name, sha256: two.sha256 }));
    expect(await h.program(await h.open({ launch: two }))).toBe("program 2");
    expect(h.guard.verifyPeer.mock.lastCall?.[0]).toEqual({ build: 2, bundleId: calendar });
  });

  it("never lets what is written beside an app bring an older build of it back", async () => {
    const h = await mac();
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    await h.program(await h.open({ launch: two }));
    const archive = path.join(h.folder, calendar, `${two.sha256}.zip`);
    // Signed by Opensteer too, and called what this Home asks for.
    for (const build of [1, 2]) {
      await h.guard.quit(calendar);
      await writeFile(path.join(h.bundle, "Contents", "MacOS", name), "program 1");
      const record = JSON.stringify({ build, name, sha256: two.sha256 });
      await writeFile(path.join(h.folder, calendar, "installed.json"), record);
      h.guard.verifyPeer.mockClear();
      if (build === 1) {
        await rm(archive);
        await h.prepare(two);
        expect(existsSync(archive)).toBe(true);
      }
      expect(await h.program(await h.open({ launch: two }))).toBe("program 2");
      for (const [asked] of h.guard.verifyPeer.mock.calls) expect(asked.build).toBe(2);
    }
    // Going back stays this Home's own choice.
    expect(await h.program(await h.open({ launch: one }))).toBe("program 1");
  });

  it("puts in place exactly what it checked, with the plugin to itself", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    const checks: boolean[] = [];
    h.whenVerified(async () => {
      // Nobody else can be holding it, or be let in meanwhile.
      const other = await open(path.join(h.folder, "apple-calendar-dev.lock"), 0x26).catch(
        () => null,
      );
      checks.push(other === null);
      await other?.close();
    });
    await h.program(await h.open({ launch }));
    expect(checks).toEqual([true]);
  });

  it("follows no link in its folders, and closes them to everybody else", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    const elsewhere = path.join(h.home, "elsewhere");
    await mkdir(elsewhere, { mode: 0o755 });
    const support = path.join(h.home, "Library", "Application Support");
    for (const linked of [
      path.join(support, "Opensteer"),
      h.folder,
      path.join(h.folder, calendar),
      path.join(h.folder, "apple-calendar-dev.lock"),
    ]) {
      const lock = linked.endsWith(".lock");
      await mkdir(path.dirname(linked), { recursive: true });
      await rm(linked, { force: true });
      await symlink(lock ? path.join(elsewhere, "lock") : elsewhere, linked);
      await expect(h.open({ launch }), linked).rejects.toThrow(/link/u);
      expect(await stat(elsewhere).then(({ mode }) => mode & 0o777)).toBe(0o755);
      expect(existsSync(path.join(elsewhere, "lock"))).toBe(false);
      expect(h.events).not.toContain("open");
      await rm(linked);
    }
    await mkdir(h.folder, { recursive: true });
    const lock = path.join(h.folder, "apple-calendar-dev.lock");
    await writeFile(lock, "");
    for (const each of [h.folder, lock]) await chmod(each, 0o777);
    await h.program(await h.open({ launch }));
    expect((await stat(h.folder)).mode & 0o777).toBe(0o700);
    expect((await stat(lock)).mode & 0o777).toBe(0o600);
  });

  it("takes no path from what is written beside an app", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    const record = path.join(h.folder, calendar, "installed.json");
    const other = path.join(h.home, "Other.app");
    await rename(h.bundle, other);
    await writeFile(
      record,
      JSON.stringify({ build: 1, name: "../../../../../Other", sha256: launch.sha256 }),
    );
    expect(await h.apps.bundlePath(calendar)).toBeNull();
    expect(await h.program(await h.open({ launch }))).toBe("program 1");
    expect(existsSync(h.bundle)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it("starts the app again after it left or crashed", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    const socket = await h.open({ launch });
    const gone = new Promise((resolve) => socket.once("close", resolve));
    await h.guard.quit(calendar);
    await gone;
    expect(await h.program(await h.open({ launch }))).toBe("program 1");
    expect(h.state.downloads).toBe(1);
    expect(h.events.filter((event) => event === "open")).toHaveLength(2);
  });

  it("gives the chat channel exactly the version it names, and lets it wait while another is in use", async () => {
    const h = await mac({}, messagesId);
    // Any other plugin's app would be handed what Messages alone may send.
    await expect(h.open({ channel: "imessage", launch: h.publish(release(1)) })).rejects.toThrow(
      "Only Messages has a chat channel",
    );
    expect(h.fetch).not.toHaveBeenCalled();
    const [one, two] = [
      h.publish(release(1, { bundleId: messagesId })),
      h.publish(release(2, { bundleId: messagesId })),
    ];
    const channel = async (launch: MacAppLaunch) =>
      await h.program(await h.open({ channel: "imessage", launch }));
    expect(await channel(one)).toBe("program 1");

    // The Mac takes version 2 over: the session that tries it is open, nothing is settled yet.
    const taking = await h.open({ launch: two });
    h.events.length = 0;
    await expect(channel(one)).rejects.toThrow("is being updated on this Mac");
    expect(h.events).toEqual([]);
    expect(taking.destroyed).toBe(false);
    // Accepted, the channel is told of version 2 and goes to it at once, beside that session.
    expect(await channel(two)).toBe("program 2");
    // Refused instead, the Home puts back the version it had, and the channel gets that.
    taking.destroy();
    const settled = await h.open({ launch: one });
    await h.program(settled);
    expect(await channel(one)).toBe("program 1");
    await vi.waitFor(() => expect(settled.closed).toBe(true));
    // By itself the channel never changes which version is here, nor takes one before its own.
    h.events.length = 0;
    await expect(channel(two)).rejects.toThrow("is being updated on this Mac");
    expect(h.events).toEqual([]);
    await h.program(await h.open({ launch: two }));
    expect(await channel(two)).toBe("program 2");
  });

  it.each([
    ["two Homes this Mac is joined to", false],
    ["two Opensteers on this Mac", true],
  ])("keeps one version in place for %s, and never lets them take turns", async (_who, beside) => {
    const h = await mac({}, messagesId);
    const other = beside ? new PluginApps({ ...h.options, instance: "Beta" }) : h.apps;
    cleanups.push(() => other.stop());
    // Beside each other they may well have the same Home.
    const second = other.for(beside ? "dep_one" : "dep_two");
    const [one, two] = [
      h.publish(release(1, { bundleId: messagesId })),
      h.publish(release(2, { bundleId: messagesId })),
    ];
    const both = [
      { home: h, launch: one },
      { home: second, launch: two },
    ];
    /** Each one's agents call the plugin, and each one's chat channel asks for messages. */
    const round = async () => {
      const programs: string[] = [];
      for (const { home, launch } of both)
        for (const open of [{ launch }, { channel: "imessage" as const, launch }])
          programs.push(await h.program(await home.open(open)));
      return programs;
    };
    expect(await round()).toEqual(["program 1", "program 1", "program 2", "program 2"]);
    // The one on the earlier version is served by the newer copy from here on.
    h.events.length = 0;
    for (let again = 0; again < 5; again += 1)
      expect(await round()).toEqual(Array<string>(4).fill("program 2"));
    expect(h.events.filter((event) => event !== "tools/list")).toEqual([]);

    // Going back leaves it there too, and is told why before anything stops.
    await h.program(await h.open({ launch: two }));
    h.events.length = 0;
    await expect(h.prepare(one)).rejects.toThrow("Another Opensteer on this Mac uses a newer");
    expect(h.events).toEqual([]);

    // Once the other has not used it for a week, this one's own version counts again.
    await h.lastUsed(-8 * day);
    await h.prepare(one);
    expect(await h.program(await h.open({ launch: one }))).toBe("program 1");
  });

  it("gives a Home its own version back when a newer one of another Home does not start", async () => {
    const h = await mac();
    const second = h.apps.for("dep_two");
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    for (const home of [h, second]) await h.program(await home.open({ launch: one }));
    await h.guard.quit(calendar);
    h.state.startsOnly = "program 1";
    await expect(second.open({ launch: two })).rejects.toThrow("did not start");
    // Newer, and wanted by the other Home, but it serves nobody.
    expect(await h.program(await h.open({ launch: one }))).toBe("program 1");
    expect(await h.program(await second.open({ launch: one }))).toBe("program 1");
  });

  it("asks a new process again when a running one says it is refused", async () => {
    const h = await mac();
    h.state.allowed = { calendars: "denied" };
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    // Switched on in System Settings while the app runs.
    h.state.allowed = { calendars: "granted" };
    await h.apps.refused(calendar);
    expect(await h.apps.state()).toEqual({
      [calendar]: { name, permissions: { calendars: "denied" } },
    });
    expect(h.permissionsChanged).toHaveBeenCalledTimes(1);
    expect(await h.apps.permissions(calendar)).toEqual({ calendars: "granted" });
    expect(h.permissionsChanged).toHaveBeenCalledTimes(2);

    // Known to have everything, it is left asleep.
    const before = h.events.length;
    expect(await h.apps.state({ fresh: true })).toEqual({
      [calendar]: { name, permissions: { calendars: "granted" } },
    });
    expect(h.events).toHaveLength(before);
  });

  it("asks an app again once the person was in System Settings, and starts none for a list", async () => {
    const h = await mac();
    await h.program(await h.open({ launch: h.publish(release(1)) }));
    const says = (calendars: "denied" | "granted") => ({
      [calendar]: { name, permissions: { calendars } },
    });
    expect(await h.apps.state({ fresh: true })).toEqual(says("granted"));

    // Switched off in System Settings, which ends the app and tells nobody.
    const switchTo = async (calendars: "denied" | "granted") => {
      await h.guard.quit(calendar);
      h.state.allowed = { calendars };
      h.events.length = 0;
      h.permissionsChanged.mockClear();
    };
    await switchTo("denied");
    expect(await h.apps.state()).toEqual(says("granted"));
    expect(await h.apps.state({ fresh: true })).toEqual(says("granted"));
    expect(h.events).toEqual([]);

    // Back from there, a list still waits for nobody, and is told what the app says.
    h.apps.recheck();
    expect(await h.apps.state()).toEqual(says("granted"));
    await vi.waitFor(() => expect(h.permissionsChanged).toHaveBeenCalledTimes(1));
    expect(await h.apps.state()).toEqual(says("denied"));
    expect(h.events).toEqual(["open", "opensteer/permissions"]);

    // A page that shows it waits for the app.
    await switchTo("granted");
    expect(await h.apps.state({ fresh: true })).toEqual(says("granted"));
    await switchTo("denied");
    h.apps.recheck();
    expect(await h.apps.state({ fresh: true })).toEqual(says("denied"));
  });

  it("asks each app once by itself what it may, after Opensteer started and after an update", async () => {
    const h = await mac();
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    await h.program(await h.open({ launch: one }));
    await h.guard.quit(calendar);

    // Opensteer starts again: nobody called the app since.
    const again = new PluginApps(h.options);
    cleanups.push(() => again.stop());
    h.events.length = 0;
    expect(await again.state()).toEqual({ [calendar]: { name, permissions: {} } });
    await vi.waitFor(() => expect(h.permissionsChanged).toHaveBeenCalledTimes(1));
    expect(h.events).toEqual(["open", "opensteer/permissions"]);
    expect(await again.state()).toEqual({
      [calendar]: { name, permissions: { calendars: "granted" } },
    });
    expect(h.events).toHaveLength(2);

    // Another version may ask macOS for more than the one before.
    h.state.allowed = { calendars: "granted", contacts: "requestable" };
    await h.program(await again.for("dep_one").open({ launch: two }));
    expect(await again.state()).toEqual({ [calendar]: { name, permissions: {} } });
    await vi.waitFor(() => expect(h.permissionsChanged).toHaveBeenCalledTimes(2));
    expect(await again.state()).toEqual({ [calendar]: { name, permissions: h.state.allowed } });
  });

  it("asks an app that cannot say what it may no more than once by itself", async () => {
    const h = await mac();
    await h.program(await h.open({ launch: h.publish(release(1)) }));
    await h.guard.quit(calendar);
    h.state.startsOnly = "nothing";
    const starts = () => h.events.filter((event) => event === "open").length;
    h.events.length = 0;
    await h.apps.state();
    // Whatever is asked next waits for that one.
    await expect(h.apps.refused(calendar)).rejects.toThrow("did not start");
    // Each start is made twice: the first process to end may have been going already.
    expect(starts()).toBe(4);
    await h.apps.state();
    await expect(h.apps.refused(calendar)).rejects.toThrow("did not start");
    expect(starts()).toBe(6);
    expect(h.permissionsChanged).not.toHaveBeenCalled();
  });

  it("starts the app anew once the person has allowed what macOS asked", async () => {
    const h = await mac();
    h.state.allowed = { calendars: "granted" };
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    h.events.length = 0;
    expect(await h.apps.request(calendar, "calendars")).toEqual({ calendars: "granted" });
    expect(h.events).toEqual(["opensteer/permissions/request", "opensteer/quit"]);
  });

  it("asks again when its app is ended under macOS's question", async () => {
    const h = await mac();
    h.state.allowed = { contacts: "requestable" };
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    h.events.length = 0;
    h.state.asking = new Promise(() => undefined);
    const asked = h.apps.request(calendar, "contacts");
    await vi.waitFor(() => expect(h.events).toEqual(["opensteer/permissions/request"]));
    // As System Settings does, to give it what was just switched on.
    h.state.asking = null;
    h.state.allowed = { contacts: "granted" };
    await h.guard.quit(calendar);
    expect(await asked).toEqual({ contacts: "granted" });
    expect(h.events).toEqual([
      "opensteer/permissions/request",
      "quit",
      "open",
      "opensteer/permissions/request",
      "opensteer/quit",
    ]);
  });

  it("gives up asking when every app that asks goes", async () => {
    const h = await mac();
    h.state.allowed = { contacts: "requestable" };
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    h.state.asking = new Promise(() => undefined);
    const asked = h.apps.request(calendar, "contacts").catch((error: Error) => error.message);
    const asks = () => h.events.filter((event) => event === "opensteer/permissions/request").length;
    for (let ended = 1; ended <= 5; ended += 1) {
      await vi.waitFor(() => expect(asks()).toBe(ended));
      await h.guard.quit(calendar);
    }
    expect(await asked).toBe("The app closed its connection.");
    expect(asks()).toBe(5);
  });

  it("ends no question in front of the person to read what macOS allows", async () => {
    const h = await mac();
    h.state.allowed = { contacts: "requestable", "full-disk-access": "denied" };
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    h.events.length = 0;
    const answer = Promise.withResolvers<void>();
    h.state.asking = answer.promise;
    const asked = h.apps.request(calendar, "contacts");
    await vi.waitFor(() => expect(h.events).toEqual(["opensteer/permissions/request"]));
    // An agent's call was just refused, and every page and Runner looks again.
    await h.apps.refused(calendar);
    await h.apps.state({ fresh: true });
    expect(h.events).not.toContain("opensteer/quit");
    answer.resolve();
    expect(await asked).toMatchObject({ contacts: "requestable" });
    // The question is over: a refusal is asked of a new process again.
    await h.apps.permissions(calendar);
    expect(h.events).toContain("opensteer/quit");
  });

  it("keeps what macOS allowed through an update and a rollback, and takes it back on removal", async () => {
    const h = await mac();
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    for (const launch of [one, two, one]) await h.program(await h.open({ launch }));
    const taken = () => h.events.filter((event) => event.startsWith("tccutil"));
    expect(taken()).toEqual([]);
    await h.remove(calendar);
    // Once it is gone it can use nothing, and while it is there macOS still knows it.
    expect(h.events.slice(-2)).toEqual(["quit", `tccutil reset All ${calendar}`]);
    expect(existsSync(h.bundle)).toBe(false);

    await h.program(await h.open({ launch: one }));
    h.state.keepsGrants = true;
    await h.remove(calendar);
    expect(taken()).toHaveLength(2);
    expect(existsSync(h.bundle)).toBe(false);
  });

  it("removes the app and everything it kept", async () => {
    const h = await mac();
    const launch = h.publish(release(1));
    await h.program(await h.open({ launch }));
    await mkdir(path.join(h.folder, calendar, "Files"));
    h.guard.quit.mockRejectedValueOnce(new Error("busy"));
    await expect(h.remove(calendar)).rejects.toThrow(`${name} is finishing something`);
    expect(existsSync(h.bundle)).toBe(true);
    await h.remove(calendar);
    expect(await readdir(h.folder)).toEqual(["apple-calendar-dev.lock"]);
    expect(await h.apps.state({ fresh: true })).toEqual({});
    await h.remove(calendar);
  });

  it("leaves the app and what macOS allowed it to another Home, and goes with the last", async () => {
    const h = await mac({}, messagesId);
    const second = h.apps.for("dep_two");
    const launch = h.publish(release(1, { bundleId: messagesId }));
    await h.program(await h.open({ launch }));
    // The other one has only its chat channel there.
    const chat = await second.open({ channel: "imessage", launch });
    h.events.length = 0;
    await h.remove(messagesId);
    expect(h.events).toEqual([]);
    expect(await h.program(chat)).toBe("program 1");
    await second.remove(messagesId);
    expect(h.events.slice(-2)).toEqual(["quit", `tccutil reset All ${messagesId}`]);
    expect(existsSync(h.bundle)).toBe(false);

    // One that has not used it for a week keeps nothing here.
    for (const home of [h, second]) await h.program(await home.open({ launch }));
    await h.lastUsed(-8 * day);
    await h.remove(messagesId);
    expect(existsSync(h.bundle)).toBe(false);
  });

  it("takes no time still to come for a time the app was used", async () => {
    const h = await mac();
    const second = h.apps.for("dep_two");
    const [one, two] = [h.publish(release(1)), h.publish(release(2))];
    for (const home of [h, second]) await h.program(await home.open({ launch: two }));
    await h.lastUsed(365 * day);
    // It neither holds back a version, nor stands once its own Home used the app.
    await h.prepare(one);
    expect(await h.program(await h.open({ launch: one }))).toBe("program 1");
    expect((await h.uses()).filter((at) => at <= Date.now())).toHaveLength(1);
    await h.remove(calendar);
    expect(existsSync(h.bundle)).toBe(false);

    // A clock that was set back a little takes the app from nobody.
    for (const home of [h, second]) await h.program(await home.open({ launch: one }));
    await h.lastUsed(60_000);
    await h.remove(calendar);
    expect(existsSync(h.bundle)).toBe(true);
  });

  it.each([
    ["session", {}],
    ["chat channel", { channel: "imessage" }],
  ] as const)("counts a %s as use for as long as it is open", async (_what, open) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    const h = await mac({}, messagesId);
    const launch = h.publish(release(1, { bundleId: messagesId }));
    // Another Opensteer on this Mac, which knows of its own connections alone.
    const beta = new PluginApps({ ...h.options, instance: "Beta" });
    cleanups.push(() => beta.stop());
    const other = await beta.for("dep_two").open({ ...open, launch });
    await h.program(await h.open({ launch }));
    // This one's own is closed.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    await h.lastUsed(-8 * day);
    vi.advanceTimersByTime(60 * 60_000);
    await vi.waitFor(async () =>
      expect(Math.max(...(await h.uses()))).toBeGreaterThan(Date.now() - day),
    );
    await h.remove(messagesId);
    expect(existsSync(h.bundle)).toBe(true);
    expect(await h.program(other)).toBe("program 1");

    // Closed, it is noted no more.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
  });

  it("removes nothing the other kind of build put here", async () => {
    const h = await mac();
    const released = "com.opensteer.plugin.apple-calendar";
    // Nothing of it is here: a Home that is done with it is done.
    await h.remove(released);
    const kept = path.join(h.folder, released, "installed.json");
    await mkdir(path.dirname(kept), { recursive: true });
    await writeFile(kept, "{}");
    await expect(h.remove(released)).rejects.toThrow("only plugins built for development");
    expect(existsSync(kept)).toBe(true);
    expect(h.events).toEqual([]);
  });

  it("does nothing where this launch runs no native helpers", async () => {
    const h = await mac({ enabled: false });
    await expect(h.open({ launch: release(1).launch })).rejects.toThrow("does not run plugins");
    expect(await h.apps.state({ fresh: true })).toEqual({});
  });
});
