import { devicePermissionsOff, macPermissionPage, type MacPermission } from "@opensteer/core";
import { appsPermissions, turnOnLabel } from "@opensteer/client/host";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import type { ReactNode } from "react";
import { useDesktopPermissions, useTurnOn } from "../devices/device-permissions.js";
import { SetupFooter, SetupFrame, type SetupProgress } from "./setup-frame.js";
import { SetupList, SetupRow, SetupStatus } from "./setup-list.js";

const rows: readonly { readonly permission: MacPermission; readonly title: string }[] = [
  { permission: "screen-recording", title: "See your apps" },
  { permission: "accessibility", title: "Click and type" },
];

/** Whether this Mac still keeps apps from agents; a Mac that won't say is not asked about. */
export async function computerUseNeedsMacos(bridge: OpensteerDesktopBridge): Promise<boolean> {
  const read = await bridge.devicePermissions().catch(() => null);
  return (
    read !== null &&
    !read.computerUseOff &&
    devicePermissionsOff(read.permissions, appsPermissions).length > 0
  );
}

/**
 * Setup's step on a Mac whose apps agents may use: what macOS itself still has to allow. Nothing
 * opens until the person turns it on, and skipping leaves the same button on this Mac's page.
 */
export function ComputerUseStep({
  onBack,
  onDone,
  progress,
  unread,
}: {
  readonly onBack?: () => void;
  readonly onDone: (allowed: boolean) => void;
  readonly progress: SetupProgress;
  /** Shown instead of asking, while what agents may use here can't be read. */
  readonly unread: ReactNode;
}) {
  const here = useDesktopPermissions();
  const turnOn = useTurnOn();
  // Only what macOS says is on is on: one it can't answer for yet is still asked for.
  const off = appsPermissions.filter((key) => here?.permissions[key] !== "granted");
  const allowed = off.length === 0;
  const blocked = here?.computerUseOff ?? null;
  const moveOn = allowed || blocked !== null;
  return (
    <SetupFrame
      description="Agents can then use the apps on this Mac."
      footer={
        <SetupFooter
          action={
            <button
              className="btn btn--primary"
              disabled={!moveOn && (here === null || unread !== null)}
              onClick={() => (moveOn ? onDone(allowed) : turnOn(off))}
              type="button"
            >
              {moveOn ? "Continue" : turnOnLabel}
            </button>
          }
          onBack={onBack}
          onSkip={moveOn ? undefined : () => onDone(false)}
          skipLabel="Skip for now"
        />
      }
      progress={progress}
      stepKey="computer-use"
      title="Allow Computer Use"
    >
      {unread ?? (
        <SetupList label="macOS permissions">
          {rows.map(({ permission, title }) => (
            <SetupRow
              detail={macPermissionPage(permission, here?.asksHowMuch === true)}
              key={permission}
              title={title}
              trailing={off.includes(permission) ? null : <SetupStatus label="On" state="ready" />}
            />
          ))}
        </SetupList>
      )}
      {blocked ? <p className="setup-frame__note">{blocked}</p> : null}
    </SetupFrame>
  );
}
