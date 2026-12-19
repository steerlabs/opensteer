import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MessageBoxOptions } from "electron";

export function createAuthorizationOpener({
  platform,
  isDefaultProtocolClient,
  openExternal,
  run = promisify(execFile),
  showMessageBox,
  writeText,
}: {
  platform: NodeJS.Platform;
  isDefaultProtocolClient: (scheme: string) => boolean;
  openExternal: (url: string) => Promise<void>;
  run?: (file: string, args: readonly string[]) => Promise<unknown>;
  showMessageBox: (options: MessageBoxOptions) => Promise<{ response: number }>;
  writeText: (url: string) => void | Promise<void>;
}): (url: string) => Promise<void> {
  function opensInOpensteer(url: string): boolean {
    try {
      return isDefaultProtocolClient(new URL(url).protocol === "http:" ? "http" : "https");
    } catch {
      // Launch Services couldn't identify the handler. Try the normal system route.
      return false;
    }
  }

  async function launch(url: string): Promise<void> {
    if (platform !== "darwin") return openExternal(url);

    // Sending an authorization back to Opensteer would open an embedded browser tab.
    if (!opensInOpensteer(url)) {
      try {
        await openExternal(url);
        return;
      } catch {
        // The registered browser may no longer be installed.
      }
    }
    await run("/usr/bin/open", ["-b", "com.apple.Safari", url]);
  }

  return async (url) => {
    try {
      await launch(url);
    } catch {
      // Keep the sign-in pending if the person chooses to open the link manually.
      const { response } = await showMessageBox({
        type: "warning",
        message: "Couldn’t open your browser for sign-in",
        detail: "Copy the link and paste it into your browser to continue.",
        buttons: ["Copy link", "Cancel"],
        cancelId: 1,
        defaultId: 0,
      });
      if (response !== 0) throw new Error("Sign-in canceled.");
      await writeText(url);
    }
  };
}
