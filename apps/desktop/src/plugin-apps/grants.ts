import {
  defaultSignedHelperRun,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";

/**
 * Takes back what macOS allows an app, one kind of it or all. macOS finds the app by its identifier,
 * so this is done while the app is still there. It changes only this person's own choices; one it
 * refuses to forget stays listed in System Settings, and nothing waits for that.
 */
export async function takeBackGrants(
  options: {
    readonly log?: ((event: string, fields: Readonly<Record<string, string>>) => void) | undefined;
    readonly run?: SignedHelperProcess | undefined;
  },
  bundleId: string,
  service = "All",
): Promise<void> {
  const { log, run = defaultSignedHelperRun } = options;
  await run("/usr/bin/tccutil", ["reset", service, bundleId]).catch((error: unknown) =>
    log?.("desktop.plugin-app.grant-kept", {
      bundleId,
      message: error instanceof Error ? error.message : "refused",
      service,
    }),
  );
}
