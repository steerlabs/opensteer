import type { MachineSummary } from "@opensteer/protocol";
import {
  computerGlyph,
  hostsDeployment,
  isServiceMachine,
  type ComputerGlyph,
} from "./computers.js";
import {
  isPhoneMachine,
  mainDeviceStatus,
  type MainComputerFacts,
  type DeviceRowTone,
} from "./devices-screen.js";
import { deviceWords } from "./devices-copy.js";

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
    readonly tone: DeviceRowTone;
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
  options: Partial<MainComputerFacts> & { readonly alwaysOn?: boolean } = {},
): readonly JoinDeviceRow[] {
  const home = options.home ?? { kind: options.alwaysOn ? "server" : "mac", from: "exposure" };
  const listed = machines.filter((machine) => !isServiceMachine(machine) && machine.id !== thisId);
  const rank = (machine: MachineSummary) =>
    hostsDeployment(machine) ? 0 : isPhoneMachine(machine) ? 2 : 1;
  return [...listed]
    .sort((a, b) => rank(a) - rank(b))
    .map((machine) => {
      const main = hostsDeployment(machine);
      const phone = !main && isPhoneMachine(machine);
      const state = main ? mainDeviceStatus(machine, { ...options, home }, true) : null;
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
        status: state ? { label: state.status, tone: state.tone } : null,
      };
    });
}
