import type { MachineSummary } from "@opensteer/protocol";
import {
  computerGlyph,
  computerPresence,
  hostsDeployment,
  isServiceMachine,
  type ComputerGlyph,
} from "./computers.js";
import { isPhoneMachine } from "./devices-screen.js";
import { deviceWords } from "./devices-copy.js";
import { isDeviceAsleep } from "./devices.js";

/** One of the account's devices, as a computer joining them sees it. */
export interface JoinDeviceRow {
  readonly id: string;
  readonly name: string;
  readonly glyph: ComputerGlyph;
  /** Whether the agents run on it. */
  readonly main: boolean;
  /** "Your agents run here", "Phone" or "Computer". */
  readonly detail: string;
  /** Only the computer the agents run on says whether it can be reached now. */
  readonly status: {
    readonly label: string;
    readonly tone: "online" | "asleep" | "offline";
  } | null;
}

/**
 * The devices a computer joins: the one the agents run on first, then the other computers, then
 * the phones. The joining computer itself is left out; the screen draws it apart, as the new one,
 * right below the computer the agents run on so it stays in view however many devices there are.
 */
export function joinDeviceRows(
  machines: readonly MachineSummary[],
  thisId: string | null,
  options: {
    /** The agents run on a Cloud Computer or a server, which is On or Not responding. */
    readonly alwaysOn?: boolean;
  } = {},
): readonly JoinDeviceRow[] {
  const listed = machines.filter((machine) => !isServiceMachine(machine) && machine.id !== thisId);
  const rank = (machine: MachineSummary) =>
    hostsDeployment(machine) ? 0 : isPhoneMachine(machine) ? 2 : 1;
  return [...listed]
    .sort((a, b) => rank(a) - rank(b))
    .map((machine) => {
      const main = hostsDeployment(machine);
      const phone = !main && isPhoneMachine(machine);
      return {
        id: machine.id,
        name: machine.name,
        glyph: phone ? "phone" : computerGlyph(machine),
        main,
        detail: main
          ? deviceWords("join.main")
          : phone
            ? deviceWords(machine.device?.platform === "ios" ? "join.iphone" : "join.phone")
            : deviceWords("join.computer"),
        status: main ? mainStatus(machine, options.alwaysOn === true) : null,
      };
    });
}

/** Awake or Asleep for a person's computer; On or Not responding for one that never sleeps. */
function mainStatus(
  machine: MachineSummary,
  alwaysOn: boolean,
): NonNullable<JoinDeviceRow["status"]> {
  if (machine.status === "offline")
    return {
      label: computerPresence({ awake: false, alwaysOn }),
      tone: !alwaysOn && isDeviceAsleep(machine) ? "asleep" : "offline",
    };
  return { label: computerPresence({ awake: true, alwaysOn }), tone: "online" };
}
