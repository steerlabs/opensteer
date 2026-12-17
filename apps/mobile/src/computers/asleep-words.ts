import { clientDisplayName } from "@opensteer/client/feedback";
import type { SFSymbolName } from "../ui/symbol.js";

/**
 * The quiet way on under "{computer} is asleep", wherever a screen says it: the Welcome, and the
 * gate a screen shows while it can't reach that computer.
 */
export const cantWakeLabel = "Can't wake it?";

export interface AsleepTip {
  readonly symbol: SFSymbolName;
  readonly text: string;
}

/**
 * What to try when the computer the agents run on doesn't wake, in the order to try it. `name`
 * is that computer's own name; without a safe one, "your computer".
 */
export function asleepTips(name: string | null | undefined): readonly AsleepTip[] {
  return [
    { symbol: "laptopcomputer", text: `Wake ${clientDisplayName(name)}, or open its lid.` },
    { symbol: "globe", text: "Check it's on and online." },
    { symbol: "desktopcomputer", text: "Or sign in on another computer to run your agents there." },
  ];
}
