import { createContext, useMemo, useState, type ReactNode } from "react";

/** A device switch just turned on here whose macOS grant is still missing. */
export interface DeviceGrantFollowUp {
  readonly access: string;
  readonly deploymentId: string | null;
  readonly machineId: string;
  readonly machineName: string;
  /** The subagent that asked, so its own view keeps the follow-up too. */
  readonly nodeId: string | null;
  readonly requestId: string;
  /** The view whose dock it was pressed in (`RequestStack`'s `scope`): a task's, or an agent's. */
  readonly scope: string;
}

export const DeviceGrantFollowUpContext = createContext<{
  readonly followUps: readonly DeviceGrantFollowUp[];
  readonly retain: (followUp: DeviceGrantFollowUp) => void;
  readonly release: (requestId: string) => void;
} | null>(null);

export const DeviceGrantDock = createContext<string | null>(null);

/**
 * Fulfilling a device.access Request takes its card, and often its whole surface (a subagent's
 * footer, Voice's ask), off the screen. The workspace keeps the macOS grants the switch still
 * needs, so "Allow" carries on into them wherever it was pressed.
 */
export function DeviceGrantFollowUpProvider({ children }: { readonly children: ReactNode }) {
  const [followUps, setFollowUps] = useState<readonly DeviceGrantFollowUp[]>([]);
  const value = useMemo(
    () => ({
      followUps,
      retain: (followUp: DeviceGrantFollowUp) =>
        setFollowUps((current) => [
          ...current.filter(
            (entry) =>
              entry.requestId !== followUp.requestId &&
              !(
                entry.deploymentId === followUp.deploymentId &&
                entry.machineId === followUp.machineId &&
                entry.access === followUp.access
              ),
          ),
          followUp,
        ]),
      release: (requestId: string) =>
        setFollowUps((current) => current.filter((entry) => entry.requestId !== requestId)),
    }),
    [followUps],
  );
  return <DeviceGrantFollowUpContext value={value}>{children}</DeviceGrantFollowUpContext>;
}
