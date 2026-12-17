import type { MachineSummary } from "@opensteer/protocol";

/**
 * Whether a Home keeps this phone when its app signs out: the one rule its leave follows and
 * every word about that leave says. A Home with unified phones keeps a phone whose listed drivers
 * include screen control, whether or not that screen is attached right now. One it lists without
 * screen control goes, as on any Home. One it doesn't list yet, or lists without saying its
 * drivers, is never removed from here, and nothing is said about it (`screen` absent).
 *
 * A Home not read (`home` null) decides nothing: `keepsPhone` is absent, and then the leave never
 * removes the phone from here. It only ends this phone's own sign-in there, or hands the Home the
 * signed leave to apply its own rule, and the words say it is not known.
 */
export interface PhoneKept {
  readonly keepsPhone?: boolean;
  readonly screen?: boolean;
}

export function phoneKept(
  home: {
    /** The Home keeps a phone's screen control when its app leaves. */
    readonly unified: boolean;
    /** This phone as the Home lists it; undefined while it doesn't. */
    readonly listed: Pick<MachineSummary, "drivers"> | undefined;
  } | null,
): PhoneKept {
  if (home === null) return {};
  const { listed, unified } = home;
  const keepsPhone =
    unified &&
    (listed?.drivers === undefined || listed.drivers.some((driver) => driver.role === "screen"));
  return unified && listed?.drivers === undefined
    ? { keepsPhone }
    : { keepsPhone, screen: keepsPhone };
}

/**
 * The rule read from a Home as this phone holds it: not known (`phoneKept(null)`) when it isn't
 * read, or before its capabilities say whether it keeps phones (`unifiedPhonesAvailable` absent).
 * The leave and every word about it read a Home through this, so they can't disagree.
 */
export function phoneKeptBy(
  home:
    | {
        readonly machines: readonly MachineSummary[];
        readonly unifiedPhonesAvailable?: boolean | undefined;
      }
    | null
    | undefined,
  runnerId: string | null | undefined,
): PhoneKept {
  if (home?.unifiedPhonesAvailable === undefined) return phoneKept(null);
  return phoneKept({
    unified: home.unifiedPhonesAvailable,
    listed: listedPhone(home.machines, runnerId),
  });
}

/** This phone in a Home's list, by the runner it enrolled as; undefined before it enrolled. */
export function listedPhone<Machine extends Pick<MachineSummary, "id" | "selfRunnerId">>(
  machines: readonly Machine[],
  runnerId: string | null | undefined,
): Machine | undefined {
  if (runnerId === null || runnerId === undefined) return undefined;
  return machines.find((machine) => machine.selfRunnerId === runnerId || machine.id === runnerId);
}
