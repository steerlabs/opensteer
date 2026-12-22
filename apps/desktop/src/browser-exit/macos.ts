import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import {
  BrowserExitService,
  normalizeExitBinding,
  type ApprovalOutcome,
  type ExitBinding,
  type ServiceRegistrationState,
} from "./exit-service.js";
import { callHelper, type HelperCall } from "./helper.js";

type ServiceManager = (action: "enable" | "status" | "remove") => "approved" | "pending" | "off";

const defaultSocketPath = "/var/run/opensteer/home-exit.sock";

function sha256IfExists(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

export async function desktopBrowserExit(options: {
  changed: (removable: boolean) => void;
  packaged: boolean;
  dataDirectory: string;
  resources: string;
  confirm: (homeName: string) => Promise<boolean>;
  hold: (active: boolean) => void;
  helper?: HelperCall;
  service?: ServiceManager;
  pollMs?: number;
  socketPath?: string;
  helperBinaryPath?: string;
}) {
  if (process.platform !== "darwin") return;
  const addon = path.join(options.resources, "home-exit", "service.node");
  const bundled = options.packaged && existsSync(addon);
  const file = path.join(options.dataDirectory, "browser-exit.json");
  const socketPath = options.socketPath ?? defaultSocketPath;
  const fileExists = existsSync(file);
  const socketExists = existsSync(socketPath);

  // Unbundled / unpackaged builds stay completely absent unless this Mac still
  // has a browser-exit footprint (downgrade, corrupt file, or live socket) that
  // the owner must still be able to remove.
  if (!bundled && !fileExists && !socketExists) return;

  let binding: ExitBinding | null = null;
  if (fileExists) {
    try {
      binding = normalizeExitBinding(JSON.parse(await readFile(file, "utf8")));
    } catch {
      // Corrupt binding file: coerce to "off" so reconcile tears down & Remove stays visible.
      binding = { desired: "off", corrupt: true, removedLocally: false };
    }
  } else if (socketExists) {
    // Live helper socket without a binding file: treat as unwanted residue to clean up.
    binding = { desired: "off", corrupt: true, removedLocally: false };
  }

  const helper = options.helper ?? callHelper;
  const approvalPollMs = options.pollMs ?? 1000;
  const readyPollMs = options.pollMs ?? 250;
  const helperBinaryPath =
    options.helperBinaryPath ??
    path.join(options.resources, "..", "Library", "HelperTools", "opensteer-home-exit");

  // Load native code only after consent or when a local footprint already exists.
  let cachedService: ServiceManager | undefined = options.service;
  const loadService = (): ServiceManager | null => {
    if (cachedService) return cachedService;
    if (!bundled) return null;
    cachedService = createRequire(import.meta.url)(addon) as ServiceManager;
    return cachedService;
  };
  const service = (action: Parameters<ServiceManager>[0]) => {
    const fn = loadService();
    if (!fn) throw new Error("Service management unavailable");
    return fn(action);
  };

  let cachedHelperSha: string | null | undefined;
  const expectedBinarySha256 = () => {
    if (!bundled) return null;
    if (cachedHelperSha === undefined) cachedHelperSha = sha256IfExists(helperBinaryPath);
    return cachedHelperSha;
  };

  const unregister = async () => {
    const fn = loadService();
    if (!fn) {
      // Unbundled downgrade: helper key/stop already ran, but SMAppService
      // cannot be unregistered without the native bridge. Succeed if the socket
      // is already gone; otherwise keep Remove visible and tell the person.
      if (!existsSync(socketPath)) return;
      throw new Error("Removal pending");
    }
    if (fn("status") === "off") return;
    fn("remove");
    for (let n = 0; n < 20; n++) {
      if (fn("status") === "off") return;
      await delay(readyPollMs);
    }
    throw new Error("Removal pending");
  };

  const serviceStatus = async (): Promise<ServiceRegistrationState> => {
    const fn = loadService();
    if (!fn) return "unknown";
    try {
      return fn("status");
    } catch {
      return "unknown";
    }
  };

  const restartForUpdate = async (): Promise<boolean> => {
    const expected = expectedBinarySha256();
    if (!expected) return false;
    // Ask the running helper to exit non-zero (75) so launchd KeepAlive
    // respawns the updated bundled binary without a Login Items re-prompt.
    const askedRestart = await helper("stop", { restart: true })
      .then(() => true)
      .catch(() => false);
    if (askedRestart) {
      for (let n = 0; n < 20; n++) {
        await delay(readyPollMs);
        const st = await helper("status").catch(() => null);
        if (st && st.binarySha256 === expected) return true;
      }
    }
    // Fallback for older helper binaries that exit 0 on /v1/stop or reject {restart:true}:
    // stop and bounce SMAppService registration so launchd loads the new binary.
    await helper("stop", {}).catch(() => undefined);
    const fn = loadService();
    if (!fn) return false;
    try {
      if (fn("status") !== "off") {
        fn("remove");
        for (let n = 0; n < 20 && fn("status") !== "off"; n++) await delay(readyPollMs);
      }
      fn("enable");
      for (let n = 0; n < 20; n++) {
        await delay(readyPollMs);
        const st = await helper("status").catch(() => null);
        if (st && (!st.binarySha256 || st.binarySha256 === expected)) return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  const exitService = new BrowserExitService(
    {
      helper,
      hold: options.hold,
      canEnable: bundled,
      serviceStatus,
      expectedBinarySha256,
      restartForUpdate,
      approve: async (homeName: string): Promise<ApprovalOutcome> => {
        if (!bundled) return "declined";
        if (!(await options.confirm(homeName))) return "declined";
        const installing = service("status") === "off";
        let state = service("enable");
        for (let attempt = 0; attempt < 90 && state === "pending"; attempt++) {
          await delay(approvalPollMs);
          state = service("status");
        }
        if (state !== "approved") {
          if (installing && state !== "off") {
            const removed = await unregister()
              .then(() => true)
              .catch(() => false);
            if (!removed) return "cleanup_failed";
          }
          return "declined";
        }
        for (let n = 0; n < 12; n++) {
          if (await helper("status").catch(() => null)) {
            return installing ? "installed" : "existing";
          }
          await delay(readyPollMs);
        }
        // Approved in System Settings, but the helper never answered /v1/status:
        // clean up immediately if we just registered it so no root daemon is orphaned.
        if (installing) {
          await helper("stop", {}).catch(() => undefined);
          const removed = await unregister()
            .then(() => true)
            .catch(() => false);
          if (!removed) return "cleanup_failed";
        }
        return "declined";
      },
      unregister,
      save: async (b) => {
        if (b) await replacePrivateFileAtomically(file, JSON.stringify(b));
        else await rm(file, { force: true });
        options.changed(!!b && (b.desired === "chosen" || !b.removedLocally));
      },
    },
    binding,
  );

  // Reconcile immediately at startup ONLY when this Mac already has a persisted
  // intent or local footprint; untouched Macs remain completely inert.
  if (binding) {
    void exitService.reconcile().catch(() => undefined);
  }

  return exitService;
}
