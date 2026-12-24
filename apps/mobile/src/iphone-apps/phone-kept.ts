import type { MachineSummary } from "@opensteer/protocol";

/**
 * Whether a Home keeps this phone, with screen control only, when its app signs out: one whose
 * listed drivers include screen control, whether or not that screen is attached right now.
 * Undefined until that Home's list says, and then the words say it is not known.
 */
export function phoneKeepsScreen(
  machines: readonly MachineSummary[] | undefined,
  runnerId: string | null | undefined,
): boolean | undefined {
  return listedPhone(machines ?? [], runnerId)?.drivers?.some((driver) => driver.role === "screen");
}

/** This phone in a Home's list, by the runner it enrolled as; undefined before it enrolled. */
export function listedPhone<Machine extends Pick<MachineSummary, "id" | "selfRunnerId">>(
  machines: readonly Machine[],
  runnerId: string | null | undefined,
): Machine | undefined {
  if (runnerId === null || runnerId === undefined) return undefined;
  return machines.find((machine) => machine.selfRunnerId === runnerId || machine.id === runnerId);
}
