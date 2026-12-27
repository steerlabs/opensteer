import type { MachineSummary } from "@opensteer/protocol";

/**
 * Only an attached screen driver keeps the phone listed when its app leaves.
 * Its computer can be offline. The Home can also show a detached driver as history.
 */
export function phoneKeepsScreen(
  machines: readonly MachineSummary[] | undefined,
  runnerId: string | null | undefined,
): boolean | undefined {
  return listedPhone(machines ?? [], runnerId)?.drivers?.some(
    (driver) => driver.role === "screen" && driver.attached && driver.runnerId !== runnerId,
  );
}

/** This phone in a Home's list, by the runner it enrolled as; undefined before it enrolled. */
export function listedPhone<Machine extends Pick<MachineSummary, "id" | "selfRunnerId">>(
  machines: readonly Machine[],
  runnerId: string | null | undefined,
): Machine | undefined {
  if (runnerId === null || runnerId === undefined) return undefined;
  return machines.find((machine) => machine.selfRunnerId === runnerId || machine.id === runnerId);
}
