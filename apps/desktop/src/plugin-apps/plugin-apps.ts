import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import path from "node:path";
import type { MacPluginPermission, MacPluginPermissions } from "@opensteer/core";
import {
  MacAppBundleIdSchema,
  MacAppLaunchSchema,
  macAppBundlePrefix,
  type MacAppLaunch,
} from "@opensteer/integration-core/local-mcp";
import {
  PluginAppPermissionsResultSchema,
  messagesAppBundleId,
  pluginAppMaxFrameBytes,
  type PluginAppSessionOpen,
  type PluginAppsState,
} from "@opensteer/protocol";
import { delay } from "@opensteer/shared/delay";
import {
  LengthPrefixedJsonReader,
  encodeLengthPrefixedJson,
} from "@opensteer/shared/lengthPrefixedJson";
import {
  ensureMacPluginFolder,
  macPluginAppFolder,
  macPluginAppLock,
  macPluginAppsFolder,
} from "@opensteer/shared/macPluginApps";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { z } from "zod";
import { opensteerDeveloperIdRequirement } from "../signed-helpers/developer-id.js";
import {
  defaultSignedHelperRun,
  isSignedHelperSocketAbsent,
  openSignedHelperSocket,
  signedHelperSignaturePolicy,
  verifySignedHelperSignature,
  withSignedHelperLifecycleLock,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";
import {
  assertArchiveUrl,
  downloadPluginApp,
  takeKeptArchive,
  unpackPluginApp,
} from "./app-archive.js";
import { takeBackGrants } from "./grants.js";
import type { PluginAppGuard } from "./guard.js";

/** What a plugin's app may claim of macOS, and nothing that would let other code into it. */
const allowedEntitlements = [
  "com.apple.security.automation.apple-events",
  "com.apple.security.personal-information.addressbook",
  "com.apple.security.personal-information.calendars",
];
/** A development app is another app to macOS, so it never meets the installed Opensteer's. */
const developmentSuffix = "-dev";
const lockTimeoutMs = 60_000;
/** Only a slow app needs it, on a busy Mac: one that ended is noticed at once. */
const connectTimeoutMs = 30_000;
/** macOS refuses to open an app that is quitting that very moment, so it is asked again. */
const reopenAfterMs = 500;
const maximumRefusals = 5;
const readTimeoutMs = 10_000;
/** macOS's question waits for the person. */
const askTimeoutMs = 120_000;
/** How many processes one question may be asked of, as something else ends the one that asks. */
const maximumAsks = 5;
const quitTimeoutMs = 20_000;
const abandonedMs = 60 * 60_000;
/** An archive kept beside the app it is of: what is installed, what it replaced and what is next. */
const keptArchive = /^[0-9a-f]{64}\.zip$/u;

/** How long a Home that used an app still counts as using it. */
const inUseMs = 7 * 24 * 60 * 60_000;
const dayMs = 24 * 60 * 60_000;
const hourMs = 60 * 60_000;
/** How far after now a time may be: the clock may have been set back a little since. */
const clockSlackMs = 5 * 60_000;

const InstalledSchema = MacAppLaunchSchema.pick({ build: true, name: true, sha256: true });
/** The version each Home last asked for, and when it did. */
const HomesSchema = z.record(
  z.string(),
  MacAppLaunchSchema.pick({ build: true, sha256: true }).extend({ at: z.number() }),
);

/** Said to the person or the agent as it is. */
export class PluginAppError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PluginAppError";
  }
}
/** What is installed did not start, or is not Opensteer's: putting the app back may help. */
class PluginAppBroken extends PluginAppError {}
/** The app went before it answered. */
class PluginAppGone extends Error {
  constructor() {
    super("The app closed its connection.");
  }
}

export interface PluginAppsOptions {
  /** A source build: apps built here, from this computer or the catalog, with grants of their own. */
  readonly development: boolean;
  /** False where this launch runs no native helpers: not a Mac, or a trial. */
  readonly enabled: boolean;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly guard: PluginAppGuard;
  readonly homeDirectory?: string;
  /** What tells this Opensteer from another on this Mac, such as Beta: its data folder. */
  readonly instance: string;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  readonly run?: SignedHelperProcess;
  /** What macOS allows one of them changed: every Runner here reads it again. */
  readonly permissionsChanged?: () => void;
  readonly systemVersion: string;
  /**
   * Ends what served these plugins before them. Messages waits for it: two that each knew of its own
   * replies alone would answer the same text twice.
   */
  readonly takeOver: () => Promise<void>;
  /** Null only for a development desktop, where an ad-hoc app is allowed. */
  readonly teamId: string | null;
}

/** One installed app and where it lives. */
interface PluginAppPaths {
  readonly bundleId: string;
  /** Everything it keeps on the Mac, its bundle included. */
  readonly folder: string;
  readonly lock: string;
  /** What is installed: its name, its build and the archive it came from. */
  readonly record: string;
  /** Which version each Home that uses it is on. */
  readonly homes: string;
  readonly socket: string;
}

/**
 * The plugins on this Mac that are apps of their own (`packages/mac-plugin-kit`).
 *
 * There is one copy of an app here, for every Home this Mac is joined to and every Opensteer on it.
 * The one in place is the newest that any of them uses, and a Home on an earlier version is served by
 * it: were each to put its own in place, they would end each other's sessions for ever.
 *
 * Every Opensteer on the Mac shares one folder and one lock per app. What a Home asks for is made
 * true here and trusted nowhere: an app is put in place only as the exact archive it names, signed
 * by Opensteer under the identifier it claims, and every connection asks macOS who answers it. The
 * installed bundle itself is not trusted between: anything of this person's can write there, and
 * an app that was changed is not the one macOS then vouches for.
 *
 * Nothing runs until something is asked of it, and each app leaves by itself once nothing is.
 */
export class PluginApps {
  readonly #options: PluginAppsOptions;
  readonly #run: SignedHelperProcess;
  /** One piece of work per app at a time: two sessions never download the same app twice. */
  readonly #turns = new Map<string, Promise<unknown>>();
  /** What macOS allows each app, as it last said itself. */
  readonly #known = new Map<string, MacPluginPermissions>();
  /**
   * The apps asked what macOS allows them, whether or not they could say, since this desktop started
   * and since the person was last in System Settings.
   */
  readonly #asked = new Set<string>();
  /** The sessions each Home has open with each app now, beside the chat channel's. */
  readonly #used = new Map<string, Set<Socket>>();
  /** The apps macOS is asking the person about right now. */
  readonly #asking = new Set<string>();
  readonly #stopping = new AbortController();

  constructor(options: PluginAppsOptions) {
    this.#options = options;
    this.#run = options.run ?? defaultSignedHelperRun;
  }

  get #folder(): string {
    return macPluginAppsFolder(this.#options.homeDirectory);
  }

  /** What one Home's Runner reaches. */
  for(deploymentId: string) {
    const home = createHash("sha256")
      .update(JSON.stringify([this.#options.instance, deploymentId]))
      .digest("hex")
      .slice(0, 16);
    return {
      open: (open: PluginAppSessionOpen) => this.#connection(open, home),
      prepare: (launch: MacAppLaunch) => this.#prepare(launch, home),
      refused: (bundleId: string) => this.refused(bundleId),
      remove: (bundleId: string) => this.#remove(bundleId, home),
      state: (options?: { readonly fresh?: boolean }) => this.state(options),
    };
  }

  /**
   * A connection to the app the session names, put in place first unless another Home needs a newer
   * one. The chat channel never changes which version is in place: it goes to the one that is there,
   * and waits while a session of its own Home tries another, or has yet to replace an earlier one.
   */
  async #connection(open: PluginAppSessionOpen, home: string): Promise<Socket> {
    const { launch } = open;
    if (!("channel" in open)) return await this.#open(launch, home, false);
    const { development } = this.#options;
    const messages = `${messagesAppBundleId}${development ? developmentSuffix : ""}`;
    if (launch.bundleId !== messages) throw new PluginAppError("Only Messages has a chat channel.");
    return await this.#open(launch, home, true);
  }

  /**
   * Has another version of an app here, downloaded and checked, while the installed one goes on
   * answering: nothing of that one is touched. `open` then puts it in place without the network.
   */
  async #prepare(launch: MacAppLaunch, home: string): Promise<void> {
    const app = this.#paths(launch.bundleId);
    assertArchiveUrl(launch, this.#options.development);
    if (isVersion(await this.#installed(app), launch)) return;
    if (await this.#neededNewer(app, launch, home))
      throw new PluginAppError(
        `Another Opensteer on this Mac uses a newer version of ${launch.name}, so that one stays.`,
      );
    const staging = await this.#download(app, launch);
    try {
      await this.#unpack(app, launch, staging);
      await this.#locked(app, async () => {
        // The plugin may have left this Mac meanwhile.
        if (await this.#installed(app))
          await rename(path.join(staging, "archive.zip"), kept(app, launch.sha256));
      });
    } finally {
      await rm(staging, { force: true, recursive: true }).catch(() => undefined);
    }
  }

  /**
   * The person was in System Settings, where macOS tells nobody what they switched, nor for which
   * app. What each last said stands until the next `state` has asked it again, once.
   */
  recheck(): void {
    this.#asked.clear();
  }

  /**
   * Every app on this Mac and what macOS allows it, as far as each has said. One that has not been
   * asked since this desktop started, since it was replaced or since `recheck` is asked once, and
   * `permissionsChanged` tells what it says; it shows nothing for that. `fresh` waits, and asks each
   * that lacked something again.
   */
  async state(options: { readonly fresh?: boolean } = {}): Promise<PluginAppsState> {
    if (!this.#options.enabled) return {};
    const folders = await readdir(this.#folder).catch(() => []);
    const found = await Promise.all(
      folders
        .filter((name) => MacAppBundleIdSchema.safeParse(name).success && this.#ours(name))
        .map(async (bundleId) => {
          const record = await this.#installed(this.#paths(bundleId));
          if (!record) return [];
          const known = this.#known.get(bundleId);
          const lacks = !known || Object.values(known).some((state) => state !== "granted");
          if (!this.#asked.has(bundleId) || (options.fresh && lacks)) {
            this.#asked.add(bundleId);
            const said = this.permissions(bundleId).catch(() => undefined);
            if (options.fresh) await said;
          }
          const permissions = this.#known.get(bundleId) ?? {};
          return [[bundleId, { name: record.name, permissions }] as const];
        }),
    );
    return Object.fromEntries(found.flat());
  }

  /** Where the bundle is, for what macOS shows of it. */
  async bundlePath(bundleId: string): Promise<string | null> {
    const app = this.#paths(bundleId);
    const record = await this.#installed(app);
    return record ? path.join(app.folder, `${record.name}.app`) : null;
  }

  /**
   * What macOS allows the app, from the app itself.
   *
   * macOS settles a refusal as a process starts: one switched on in System Settings since reaches
   * only the next. So a refusal from an app that was already running is asked of a new one, unless
   * that would end a question the person has in front of them.
   */
  async permissions(bundleId: string): Promise<MacPluginPermissions> {
    return await this.#turn(bundleId, async () => {
      const app = this.#paths(bundleId);
      const { socket, launched } = await this.#locked(app, () => this.#connect(app));
      const read = await this.#askOnce(socket, "opensteer/permissions", {}, readTimeoutMs);
      if (launched || this.#asking.has(bundleId) || !Object.values(read).includes("denied"))
        return this.#learn(app, read);
      await this.#restart(app);
      const again = await this.#locked(app, () => this.#connect(app));
      return this.#learn(
        app,
        await this.#askOnce(again.socket, "opensteer/permissions", {}, readTimeoutMs),
      );
    });
  }

  /** The app just refused for want of a permission: what it has now, as it stands. */
  async refused(bundleId: string): Promise<void> {
    await this.#turn(bundleId, async () => {
      const app = this.#paths(bundleId);
      const { socket } = await this.#locked(app, () => this.#connect(app));
      this.#learn(app, await this.#askOnce(socket, "opensteer/permissions", {}, readTimeoutMs));
    });
  }

  /**
   * Puts macOS's own question for one permission in front of the person, where it has one. The
   * app starts anew once it has it, so nothing keeps what macOS said before.
   *
   * The process that asks can be ended under its question: System Settings does that to give an app
   * what was just allowed, and so does an update. The next one asks again.
   */
  async request(bundleId: string, permission: MacPluginPermission): Promise<MacPluginPermissions> {
    // Outside the app's turn: a question can stand for minutes, and nothing else waits for it.
    const app = this.#paths(bundleId);
    const ask = async (left: number): Promise<MacPluginPermissions> => {
      const { socket } = await this.#turn(bundleId, () =>
        this.#locked(app, () => this.#connect(app)),
      );
      const method = "opensteer/permissions/request";
      return await this.#askOnce(socket, method, { permission }, askTimeoutMs).catch(
        async (error: unknown) => {
          if (!(error instanceof PluginAppGone) || left === 1) throw error;
          return await ask(left - 1);
        },
      );
    };
    this.#asking.add(bundleId);
    const read = await ask(maximumAsks).finally(() => this.#asking.delete(bundleId));
    // One still busy with a call was asked to go, and does once that is done.
    if (read[permission] === "granted")
      await this.#turn(bundleId, () => this.#restart(app)).catch(() => undefined);
    return this.#learn(app, read);
  }

  /**
   * The plugin left one Home. Another that used its app lately keeps it as it is. With the last one,
   * the app finishes, quits, and everything it kept here goes, with what macOS allowed it. Only here:
   * an update or a rollback keeps that.
   */
  async #remove(bundleId: string, home: string): Promise<void> {
    await this.#turn(bundleId, async () => {
      if (!(await exists(macPluginAppFolder(bundleId, this.#options.homeDirectory)))) return;
      const app = this.#paths(bundleId);
      const last = await this.#locked(app, async () => {
        const { [home]: _left, ...others } = await this.#homes(app);
        if (Object.values(others).some(({ at }) => isWithin(at, inUseMs))) {
          await this.#writeHomes(app, others);
          return false;
        }
        await this.#quit(app, (await this.#installed(app))?.name);
        await takeBackGrants({ log: this.#options.log, run: this.#run }, bundleId);
        await rm(app.folder, { force: true, recursive: true });
        await rm(app.socket, { force: true });
        return true;
      });
      if (last) this.#known.delete(bundleId);
      this.#log(last ? "removed" : "left", app);
    });
  }

  /** This app is quitting. Each plugin's app leaves by itself once its sessions are gone. */
  stop(): void {
    this.#stopping.abort();
  }

  // MARK: One connection

  async #open(launch: MacAppLaunch, home: string, channel: boolean): Promise<Socket> {
    const { bundleId } = launch;
    return await this.#turn(bundleId, async () => {
      const app = this.#paths(bundleId);
      // What the Home says is held to what this Mac runs before anything is fetched.
      assertArchiveUrl(launch, this.#options.development);
      if (bundleId.startsWith(messagesAppBundleId))
        await this.#options.takeOver().catch((cause: unknown) => {
          throw new PluginAppError(
            "An earlier Opensteer is still using Messages on this Mac. Try again shortly.",
            { cause },
          );
        });
      const used = `${home} ${bundleId}`;
      const updating = () =>
        new PluginAppError(`${launch.name} is being updated on this Mac. Try again shortly.`);
      if (
        channel &&
        this.#used.get(used)?.size &&
        (await this.#homes(app))[home]?.sha256 !== launch.sha256
      )
        throw updating();
      const right = async (): Promise<boolean> => {
        const record = await this.#installed(app);
        if (!record || isVersion(record, launch)) return record !== null;
        if (!channel) return await this.#neededNewer(app, launch, home);
        // A session of its Home puts that version in place, never the channel.
        if (record.build < launch.build) throw updating();
        return true;
      };
      for (let again = false, placed = false; ;) {
        const staging = again || !(await right()) ? await this.#download(app, launch) : null;
        try {
          const socket = await this.#locked(app, async () => {
            // Read again: whoever held the lock may have installed another one, or this one.
            if (again || !(await right())) {
              if (!staging) return null;
              await this.#replace(app, launch, staging);
              placed = true;
            }
            await this.#noteUse(app, launch, home, channel);
            return (await this.#connect(app, launch.build, placed)).socket;
          });
          if (socket) {
            this.#use(app, launch, home, channel, socket);
            return socket;
          }
        } catch (error) {
          // A copy that was here is replaced by its archive, once. Just put in place, it is no good.
          if (!(error instanceof PluginAppBroken) || placed) throw error;
          this.#log("broken", app, { message: error.message });
          again = true;
        } finally {
          if (staging) await rm(staging, { force: true, recursive: true }).catch(() => undefined);
        }
      }
    });
  }

  /** A connection is use for as long as it is open, which the list says to every Opensteer here. */
  #use(app: PluginAppPaths, launch: MacAppLaunch, home: string, channel: boolean, socket: Socket) {
    if (socket.destroyed) return;
    const key = `${home} ${app.bundleId}`;
    const sessions = this.#used.get(key) ?? new Set();
    if (!channel) this.#used.set(key, sessions.add(socket));
    const noteAgain = async () => {
      // Not a Home that removed the plugin meanwhile.
      if ((await this.#homes(app))[home]) await this.#noteUse(app, launch, home, true);
    };
    const noting = setInterval(() => {
      const noted = this.#turn(app.bundleId, () => this.#locked(app, noteAgain));
      void noted.catch(() => undefined);
    }, hourMs);
    noting.unref();
    socket.once("close", () => {
      sessions.delete(socket);
      clearInterval(noting);
    });
  }

  /**
   * Whether the version in place stays although this Home is on an earlier one, because another Home
   * that used the app lately is on a newer one than that, or on the very one in place. With no other
   * Home it never does: going back a version is that Home's to choose.
   */
  async #neededNewer(app: PluginAppPaths, launch: MacAppLaunch, home: string): Promise<boolean> {
    const record = await this.#installed(app);
    if (!record || record.build < launch.build) return false;
    return Object.entries(await this.#homes(app)).some(
      ([other, { at, build, sha256 }]) =>
        other !== home &&
        isWithin(at, inUseMs) &&
        (build > launch.build || sha256 === record.sha256),
    );
  }

  /**
   * The chat channel uses the app too, and leaves it to a session to say which version: `keeps` the
   * one its Home was on.
   */
  async #noteUse(
    app: PluginAppPaths,
    launch: MacAppLaunch,
    home: string,
    keeps: boolean,
  ): Promise<void> {
    const homes = await this.#homes(app);
    const known = homes[home];
    const { build, sha256 } = (keeps && known) || launch;
    if (known && isVersion(known, { build, sha256 }) && isWithin(known.at, dayMs)) return;
    await this.#writeHomes(app, { ...homes, [home]: { at: Date.now(), build, sha256 } });
  }

  /** Under the app's lock: every Opensteer on this Mac writes here. */
  async #writeHomes(app: PluginAppPaths, homes: z.infer<typeof HomesSchema>): Promise<void> {
    const written = `${app.homes}.${randomUUID()}`;
    await writeFile(written, JSON.stringify(homes), { mode: 0o600 });
    await rename(written, app.homes);
  }

  async #homes(app: PluginAppPaths): Promise<z.infer<typeof HomesSchema>> {
    try {
      return HomesSchema.parse(JSON.parse(await readFile(app.homes, "utf8")));
    } catch {
      return {};
    }
  }

  /**
   * The app's process, started through LaunchServices if nothing answers yet, as macOS vouches. An
   * earlier build of ours that still runs is not it, only the one installed.
   *
   * `open -W` lasts as long as the process does. So a slow one gets its time, and one that ends
   * without a word is not waited for. The first to end may have been going already, unless the app
   * is `fresh`: none was left when it was put in place.
   *
   * Any program of this person can write the record, so it never says how old is good enough: a
   * session or the chat channel gets its Home's build, which is `least`, or a later one. What the
   * desktop itself asks an app, about its permissions, hands it nothing and names no build.
   */
  async #connect(
    app: PluginAppPaths,
    least = 0,
    fresh = false,
  ): Promise<{ readonly socket: Socket; readonly launched: boolean }> {
    const record = await this.#installed(app);
    if (!record) throw new PluginAppError("The plugin's app is not on this Mac yet.");
    const deadline = Date.now() + connectTimeoutMs;
    const opening = new AbortController();
    let launched = false;
    let running = false;
    let ended = 0;
    let refusals = 0;
    let refused: unknown;
    try {
      while (Date.now() < deadline) {
        this.#stopping.signal.throwIfAborted();
        // Settled before the socket is looked at, so that the last look comes after the last end.
        const over = ended >= (fresh ? 1 : 2) || refusals >= maximumRefusals;
        const socket = await openSignedHelperSocket(app.socket, () => undefined).catch(
          (error: unknown) => {
            if (isSignedHelperSocketAbsent(error)) return null;
            throw error;
          },
        );
        if (socket) {
          // Until its session reads it, nobody else hears that it broke; `destroyed` says so then.
          socket.on("error", () => undefined);
          try {
            await this.#options.guard.verifyPeer(
              { build: Math.max(record.build, least), bundleId: app.bundleId },
              socket,
              deadline - Date.now(),
            );
          } catch (error) {
            socket.destroy();
            if (error instanceof PluginAppError) throw error;
            // Whoever it is, the next app binds the path again.
            await unlink(app.socket).catch(() => undefined);
            throw new PluginAppBroken(`${record.name} was changed on this Mac.`, { cause: error });
          }
          return { launched, socket };
        }
        if (over) break;
        if (!running) {
          launched = running = true;
          const bundle = path.join(app.folder, `${record.name}.app`);
          void this.#run("/usr/bin/open", ["-g", "-W", "-a", bundle], opening.signal)
            .then(
              () => (ended += 1),
              async (error: unknown) => {
                refused = error;
                refusals += 1;
                await delay(reopenAfterMs);
              },
            )
            .finally(() => (running = false));
        }
        await delay(20);
      }
      throw new PluginAppBroken(`${record.name} did not start on this Mac.`, { cause: refused });
    } finally {
      // Ends `open`, never the app.
      opening.abort();
    }
  }

  /** One request on a connection of its own. */
  async #askOnce(
    socket: Socket,
    method: string,
    params: object,
    timeoutMs: number,
  ): Promise<MacPluginPermissions> {
    try {
      if (socket.destroyed) throw new PluginAppGone();
      const { promise, reject, resolve } = Promise.withResolvers<unknown>();
      const reader = new LengthPrefixedJsonReader(pluginAppMaxFrameBytes);
      socket.on("data", (chunk: Buffer) => {
        try {
          for (const frame of reader.push(chunk)) resolve(frame);
        } catch (error) {
          reject(error);
        }
      });
      socket.once("close", () => reject(new PluginAppGone()));
      socket.on("error", reject);
      socket.resume();
      const request = { jsonrpc: "2.0", id: 1, method, params };
      socket.write(encodeLengthPrefixedJson(request, pluginAppMaxFrameBytes));
      const answer = await withTimeout(promise, timeoutMs, {
        timeoutError: () => new Error("The app did not answer in time."),
      });
      return PluginAppPermissionsResultSchema.parse(
        (answer as { readonly result?: unknown }).result,
      ).permissions;
    } finally {
      socket.destroy();
    }
  }

  /** The running process goes once nothing is under way; the next request starts another. */
  async #restart(app: PluginAppPaths): Promise<void> {
    const { launched, socket } = await this.#locked(app, () => this.#connect(app));
    if (launched) {
      socket.destroy();
      return;
    }
    const gone = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.on("error", () => undefined);
    socket.resume();
    socket.write(
      encodeLengthPrefixedJson(
        { jsonrpc: "2.0", id: 1, method: "opensteer/quit" },
        pluginAppMaxFrameBytes,
      ),
    );
    await withTimeout(gone, quitTimeoutMs, {
      timeoutError: () => new PluginAppError("The plugin is finishing something on this Mac."),
    }).finally(() => socket.destroy());
  }

  // MARK: Putting an app in place

  /** Puts the archive, kept here or the catalog's, beside where the app will live. Answers its folder. */
  async #download(app: PluginAppPaths, launch: MacAppLaunch): Promise<string> {
    await ensureMacPluginFolder(this.#folder);
    // What a desktop that was ended here left; no download still under way is this old.
    for (const name of await readdir(this.#folder)) {
      const left = path.join(this.#folder, name);
      if (name.startsWith(".staging-") && (await ageMs(left)) > abandonedMs)
        await rm(left, { force: true, recursive: true });
    }
    const staging = path.join(this.#folder, `.staging-${randomUUID()}`);
    await mkdir(staging, { mode: 0o700 });
    try {
      const archive = path.join(staging, "archive.zip");
      if (!(await takeKeptArchive(kept(app, launch.sha256), archive, launch)))
        await downloadPluginApp(launch, archive, {
          development: this.#options.development,
          fetch: this.#options.fetch,
          signal: this.#stopping.signal,
        });
      return staging;
    } catch (error) {
      await rm(staging, { force: true, recursive: true });
      this.#log("install-failed", app, { message: messageOf(error) });
      throw new PluginAppError(
        `${launch.name} could not be downloaded on this Mac. Check its connection and try again.`,
        { cause: error },
      );
    }
  }

  /** The bundle is one of Opensteer's, exactly as the launch describes it. */
  async #verify(launch: MacAppLaunch, bundle: string): Promise<void> {
    const { development, systemVersion, teamId } = this.#options;
    await verifySignedHelperSignature(
      this.#run,
      bundle,
      {
        bundleId: launch.bundleId,
        label: launch.name,
        // `notarized` is macOS's own check of Apple's ticket for exactly this code.
        requirement: (team) =>
          `${opensteerDeveloperIdRequirement(team, launch.bundleId)}${development ? "" : " and notarized"}`,
      },
      signedHelperSignaturePolicy(teamId),
    );
    const description = await this.#run("/usr/bin/codesign", ["-dv", "--verbose=4", bundle]);
    if (!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/mu.test(description))
      throw new Error(`${launch.name} does not have the hardened runtime.`);
    const claims = unexpectedClaims(
      await this.#run("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", bundle]),
    );
    if (claims) throw new Error(`${launch.name} claims ${claims}, which no plugin may.`);
    const plist = path.join(bundle, "Contents", "Info.plist");
    const info = z
      .record(z.string(), z.unknown())
      .parse(
        JSON.parse(await this.#run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist])),
      );
    if (info.CFBundleVersion !== String(launch.build))
      throw new Error(
        `${launch.name} is build ${String(info.CFBundleVersion)}, not ${launch.build}.`,
      );
    const minimum = String(info.LSMinimumSystemVersion ?? "0");
    if (systemVersion.localeCompare(minimum, "en", { numeric: true }) < 0)
      throw new PluginAppError(`${launch.name} needs macOS ${minimum} or later.`);
  }

  /** Unpacks what was downloaded into its folder and has macOS check it. Answers the bundle. */
  async #unpack(app: PluginAppPaths, launch: MacAppLaunch, staging: string): Promise<string> {
    try {
      const unpacked = await unpackPluginApp(
        path.join(staging, "archive.zip"),
        staging,
        launch.name,
      );
      await this.#verify(launch, unpacked);
      return unpacked;
    } catch (cause) {
      this.#log("install-failed", app, { message: messageOf(cause) });
      if (cause instanceof PluginAppError) throw cause;
      throw new PluginAppError(
        `${launch.name} was not installed on this Mac. What the catalog sent is not Opensteer’s.`,
        { cause },
      );
    }
  }

  /**
   * The old copy finishes and goes, and is thrown away only once the new one is in its place. What
   * is put there was checked under the same lock, with nothing in between.
   */
  async #replace(app: PluginAppPaths, launch: MacAppLaunch, staging: string): Promise<void> {
    await ensureMacPluginFolder(app.folder);
    const record = await this.#installed(app);
    await this.#quit(app, launch.name);
    const staged = await this.#unpack(app, launch, staging);
    const bundle = path.join(app.folder, `${launch.name}.app`);
    const previous = record ? path.join(app.folder, `${record.name}.app`) : bundle;
    const aside = path.join(staging, "previous");
    const had = await exists(previous);
    if (had) await rename(previous, aside);
    try {
      await rename(staged, bundle);
      const written = path.join(staging, "installed.json");
      const { build, name, sha256 } = launch;
      const installed = { build, name, sha256 } satisfies z.infer<typeof InstalledSchema>;
      await writeFile(written, JSON.stringify(installed), { mode: 0o600 });
      await rename(written, app.record);
    } catch (error) {
      await rm(bundle, { force: true, recursive: true });
      if (had) await rename(aside, previous);
      throw error;
    }
    // Another app, which says anew what macOS allows it.
    this.#known.delete(app.bundleId);
    this.#asked.delete(app.bundleId);
    await this.#keep(app, launch, staging, record?.sha256).catch(() => undefined);
    this.#log("installed", app, { build: String(launch.build) });
  }

  /**
   * Keeps the archive of what is installed and of what it replaced, and no other: the way back from
   * a version that does not start needs no network.
   */
  async #keep(
    app: PluginAppPaths,
    { sha256 }: MacAppLaunch,
    staging: string,
    replaced: string | undefined,
  ): Promise<void> {
    await rename(path.join(staging, "archive.zip"), kept(app, sha256));
    // The same one put back in its place replaced nothing.
    if (replaced === sha256) return;
    const keep = [sha256, replaced].map((digest) => `${digest}.zip`);
    for (const name of await readdir(app.folder))
      if (keptArchive.test(name) && !keep.includes(name))
        await rm(path.join(app.folder, name), { force: true });
  }

  async #quit(app: PluginAppPaths, name = "The plugin"): Promise<void> {
    await this.#options.guard.quit(app.bundleId).catch((error: unknown) => {
      if (error instanceof PluginAppError) throw error;
      throw new PluginAppError(`${name} is finishing something on this Mac. Try again shortly.`, {
        cause: error,
      });
    });
  }

  // MARK: Small things

  #paths(bundleId: string): PluginAppPaths {
    const id = MacAppBundleIdSchema.parse(bundleId).slice(macAppBundlePrefix.length);
    const { homeDirectory } = this.#options;
    if (!this.#options.enabled)
      throw new PluginAppError("This Opensteer does not run plugins that are Mac apps.");
    // Neither kind of build starts, asks or removes what the other put here.
    if (!this.#ours(bundleId))
      throw new PluginAppError(
        this.#options.development
          ? "A development Opensteer runs only plugins built for development."
          : "This plugin is a development build.",
      );
    const folder = macPluginAppFolder(bundleId, homeDirectory);
    return {
      bundleId,
      folder,
      lock: macPluginAppLock(bundleId, homeDirectory),
      record: path.join(folder, "installed.json"),
      homes: path.join(folder, "homes.json"),
      socket: path.join(this.#folder, `${id}.sock`),
    };
  }

  #ours(bundleId: string): boolean {
    return bundleId.endsWith(developmentSuffix) === this.#options.development;
  }

  /** What is installed, or null when nothing whole is. */
  async #installed(app: PluginAppPaths): Promise<z.infer<typeof InstalledSchema> | null> {
    try {
      const record = InstalledSchema.parse(JSON.parse(await readFile(app.record, "utf8")));
      return (await exists(path.join(app.folder, `${record.name}.app`))) ? record : null;
    } catch {
      return null;
    }
  }

  /**
   * Held from choosing the app that will run until it answers, by every Opensteer on this Mac, so
   * that none starts one that another is replacing.
   */
  async #locked<T>(app: PluginAppPaths, work: () => Promise<T>): Promise<T> {
    await ensureMacPluginFolder(this.#folder);
    return await withSignedHelperLifecycleLock(
      {
        deadline: { at: Date.now() + lockTimeoutMs },
        identity: {
          lockBusy: () =>
            new PluginAppError("Another Opensteer is installing this plugin. Try again shortly."),
          unsupportedPlatformMessage: "Only a Mac runs these plugins.",
        },
        lockPath: app.lock,
      },
      work,
    );
  }

  async #turn<T>(bundleId: string, work: () => Promise<T>): Promise<T> {
    const before = this.#turns.get(bundleId);
    const turn = (async () => {
      await before?.catch(() => undefined);
      this.#stopping.signal.throwIfAborted();
      return await work();
    })();
    this.#turns.set(bundleId, turn);
    try {
      return await turn;
    } finally {
      if (this.#turns.get(bundleId) === turn) this.#turns.delete(bundleId);
    }
  }

  #learn(app: PluginAppPaths, read: MacPluginPermissions): MacPluginPermissions {
    const before = this.#known.get(app.bundleId) ?? {};
    this.#known.set(app.bundleId, read);
    this.#asked.add(app.bundleId);
    const keys = Object.keys(read) as MacPluginPermission[];
    if (keys.some((key) => before[key] !== read[key])) this.#options.permissionsChanged?.();
    return read;
  }

  #log(event: string, app: PluginAppPaths, fields: Readonly<Record<string, string>> = {}): void {
    this.#options.log?.(`desktop.plugin-app.${event}`, { bundleId: app.bundleId, ...fields });
  }
}

type Version = Pick<MacAppLaunch, "build" | "sha256">;
function isVersion(one: Version | null, other: Version): boolean {
  return one?.build === other.build && one.sha256 === other.sha256;
}

/** Whether that was less than `ms` ago. A time that is still to come is no time anything was used. */
function isWithin(at: number, ms: number): boolean {
  const ago = Date.now() - at;
  return ago < ms && ago > -clockSlackMs;
}

/** Where the archive of one version of an app is kept. */
function kept(app: PluginAppPaths, sha256: string): string {
  return path.join(app.folder, `${sha256}.zip`);
}

/** What is left of `codesign`'s own XML once all a plugin may claim is taken out of it. */
function unexpectedClaims(written: string): string {
  const allowed = allowedEntitlements.map((key) => key.replaceAll(".", "\\.")).join("|");
  return written
    .replace(/Executable=[^<>\n]*\n?$/u, "")
    .replace(new RegExp(`<key>(?:${allowed})</key>\\s*<true\\s*/>`, "gu"), "")
    .replace(/<\?xml[^<>]*>|<!DOCTYPE[^<>]*>|<\/?plist[^<>]*>|<\/?dict\s*\/?>/gu, "")
    .trim()
    .slice(0, 200);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "refused";
}

async function ageMs(file: string): Promise<number> {
  return await lstat(file).then(
    ({ mtimeMs }) => Date.now() - mtimeMs,
    () => 0,
  );
}

async function exists(file: string): Promise<boolean> {
  return await lstat(file).then(
    () => true,
    () => false,
  );
}
