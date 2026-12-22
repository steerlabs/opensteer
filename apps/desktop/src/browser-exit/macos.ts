import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { BrowserExitService, ExitBindingSchema } from "./exit-service.js";
import { callHelper, type HelperCall } from "./helper.js";

type ServiceManager = (action: "enable" | "status" | "remove") => "approved" | "pending" | "off";
export async function desktopBrowserExit(options: {
  changed: (enabled: boolean) => void;
  packaged: boolean;
  dataDirectory: string;
  resources: string;
  confirm: () => Promise<boolean>;
  hold: (active: boolean) => void;
  helper?: HelperCall;
  service?: ServiceManager;
  pollMs?: number;
}) {
  if (!options.packaged || process.platform !== "darwin") return;
  const addon = path.join(options.resources, "home-exit", "service.node");
  if (!existsSync(addon)) return;
  const file = path.join(options.dataDirectory, "browser-exit.json");
  const binding = existsSync(file)
    ? ExitBindingSchema.parse(JSON.parse(await readFile(file, "utf8")))
    : null;
  const helper = options.helper ?? callHelper;
  const approvalPollMs = options.pollMs ?? 1000;
  const readyPollMs = options.pollMs ?? 250;
  // Load native code only after consent. The socket caller is the signed app.
  const service =
    options.service ??
    ((action: Parameters<ServiceManager>[0]) =>
      (createRequire(import.meta.url)(addon) as ServiceManager)(action));
  return new BrowserExitService(
    {
      helper,
      hold: options.hold,
      approve: async () => {
        if (!(await options.confirm())) return false;
        const installing = service("status") === "off";
        let state = service("enable");
        for (let attempt = 0; attempt < 90 && state === "pending"; attempt++) {
          await delay(approvalPollMs);
          state = service("status");
        }
        if (state !== "approved") {
          if (installing && state === "pending") service("remove");
          return false;
        }
        for (let n = 0; n < 12; n++) {
          if (await helper("status").catch(() => null)) return true;
          await delay(readyPollMs);
        }
        return false;
      },
      unregister: async () => {
        service("remove");
        for (let n = 0; n < 20; n++) {
          if (service("status") === "off") return;
          await delay(readyPollMs);
        }
        throw new Error("Removal pending");
      },
      save: async (b) => {
        if (b) await replacePrivateFileAtomically(file, JSON.stringify(b));
        else await rm(file, { force: true });
        options.changed(!!b && !b.forgotten);
      },
    },
    binding ?? null,
  );
}
