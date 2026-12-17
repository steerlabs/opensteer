import { DeploymentIdSchema } from "@opensteer/core";
import type { DevicePreparedIdentity, DeviceInitialAccess } from "@opensteer/protocol";
import type { DesktopDeviceMembership } from "@opensteer/protocol/desktop";
import { outcomeWords, runAction } from "../use-action.js";

/**
 * Why this computer is not a finished device yet, with the one move that fixes it.
 * `use-from-anywhere`: the Opensteer it joins isn't reachable from elsewhere yet, which only
 * signing in on its main computer changes.
 */
export type FinishSetupCause =
  | { readonly kind: "use-from-anywhere"; readonly homeName: string }
  | { readonly kind: "bind"; readonly detail: string }
  | { readonly kind: "failed"; readonly detail: string };

/** Setup causes plus runtime recovery when an enrolled Mac's background Runner stopped. */
export type DeviceStatusCause =
  FinishSetupCause | { readonly kind: "runner-offline"; readonly detail: string };

export function finishSetupLine(cause: DeviceStatusCause): {
  readonly text: string;
  readonly action: string;
} {
  switch (cause.kind) {
    case "use-from-anywhere":
      return {
        text: `Sign in on ${cause.homeName} to finish`,
        action: "Try again",
      };
    case "bind":
      return { text: "This computer couldn’t confirm your sign-in", action: "Try again" };
    case "failed":
      return { text: "This computer isn’t added yet", action: "Add this computer" };
    case "runner-offline":
      return { text: "This computer’s background connection stopped", action: "Reconnect" };
  }
}

export interface DeviceSetupPorts {
  /** Whether the Opensteer it joins is reachable from elsewhere, or null when it can't be read. */
  readonly remoteAccessMode: () => Promise<"off" | "connect" | "private" | null>;
  readonly prepare: (name: string) => Promise<DevicePreparedIdentity>;
  readonly mint: (input: {
    readonly preparedIdentity?: DevicePreparedIdentity;
    readonly name: string;
    readonly access: DeviceInitialAccess | null;
  }) => Promise<{ readonly token: string }>;
  readonly setUp: (input: { readonly token: string; readonly name: string }) => Promise<{
    readonly runnerId: string | null;
    readonly sessionState?: DesktopDeviceMembership["sessionState"] | undefined;
    readonly sessionDetail?: string | undefined;
  }>;
  /** A retry can reach an already-joined Runner whose enrollment applied older choices. */
  readonly applyAccess: (runnerId: string, access: DeviceInitialAccess) => Promise<void>;
}

export type DeviceSetupStage = "checking" | "joining";

type DeviceSetupResult =
  | { readonly ok: true; readonly runnerId: string }
  | { readonly ok: false; readonly cause: FinishSetupCause; readonly runnerId: string | null };

/** A Host without device switches gets the old enrollment, with the Host's default switches. */
export async function setUpThisDevice(
  ports: DeviceSetupPorts,
  input: {
    readonly name: string;
    readonly access: DeviceInitialAccess;
    readonly devicesAvailable: boolean;
    readonly homeName: string;
    /** Already enrolled on this Mac: apply choices and bind without minting another enrollment. */
    readonly enrolledRunnerId?: string | null;
  },
  onStage: (stage: DeviceSetupStage) => void = () => undefined,
): Promise<DeviceSetupResult> {
  let runnerId: string | null = input.enrolledRunnerId ?? null;
  let bindFailure: string | null = null;
  if (runnerId === null) {
    onStage("checking");
    const mode = await ports.remoteAccessMode().catch(() => null);
    if (mode === "off")
      return {
        ok: false,
        cause: { kind: "use-from-anywhere", homeName: input.homeName },
        runnerId: null,
      };
    // Each step is said in the app's words; the ports' own exception text never is.
    onStage("joining");
    const joined = await runAction(null, {
      label: "add this computer",
      done: "added",
      happened: "this computer was added",
      execute: async () => {
        const preparedIdentity = input.devicesAvailable
          ? await ports.prepare(input.name)
          : undefined;
        const { token } = await ports.mint({
          ...(preparedIdentity ? { preparedIdentity } : {}),
          name: input.name,
          access: input.devicesAvailable ? input.access : null,
        });
        return ports.setUp({ token, name: input.name });
      },
    });
    if (joined.kind !== "confirmed")
      return {
        ok: false,
        cause: { kind: "failed", detail: outcomeWords(joined) ?? "" },
        runnerId: null,
      };
    runnerId = joined.value.runnerId;
    if (joined.value.sessionState === "bind-failed") {
      bindFailure = "Couldn’t confirm this computer connected.";
    }
    if (runnerId === null)
      return {
        ok: false,
        cause: { kind: "failed", detail: "This computer didn’t finish joining." },
        runnerId: null,
      };
  }
  if (!input.devicesAvailable) return { ok: true, runnerId };
  const applied = await runAction(null, {
    label: "set what this computer allows",
    done: "set",
    happened: "what this computer allows was set",
    execute: () => ports.applyAccess(runnerId, input.access),
  });
  if (applied.kind !== "confirmed")
    return { ok: false, cause: { kind: "failed", detail: outcomeWords(applied) ?? "" }, runnerId };
  if (bindFailure !== null)
    return { ok: false, cause: { kind: "bind", detail: bindFailure }, runnerId };
  return { ok: true, runnerId };
}

export async function resumeDeviceSignIn(
  bridge: Pick<
    import("@opensteer/protocol/desktop").OpensteerDesktopBridge,
    "setUpDevice" | "select"
  >,
  deploymentId: string,
): Promise<void> {
  const id = DeploymentIdSchema.parse(deploymentId);
  await bridge.setUpDevice({ deploymentId: id, runnerName: "This computer" });
  await bridge.select({ deploymentId: id });
}
