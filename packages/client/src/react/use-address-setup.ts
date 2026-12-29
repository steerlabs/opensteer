import { useCallback, useState } from "react";
import type { SetupAction } from "../host/agent-setup.js";

type Address = Extract<SetupAction, { kind: "address" }>;
type Step = "ready" | "copying" | "copied" | "manual" | "away" | "manual-away" | "returned";

/** A return means only that the person came back. The Home's sign-ins and
 * connections still take precedence over this local clipboard state. */
export function useAddressSetup(
  agent: string | null,
  address: string | null,
  copyText: (value: string) => Promise<boolean>,
) {
  const [state, set] = useState({ agent, address, step: "ready" as Step });
  if (state.agent !== agent || state.address !== address) set({ agent, address, step: "ready" });

  const returned = useCallback(() => {
    set((s) => (s.step === "away" || s.step === "manual-away" ? { ...s, step: "returned" } : s));
  }, []);

  async function copy(action: Address, expect: () => void) {
    const copying = { agent, address, step: "copying" as const };
    set(copying);
    // With no site to open, the person switches apps by hand after copying.
    if (!action.open) expect();
    const copied = await copyText(action.value).catch(() => false);
    set((current) =>
      current !== copying
        ? current
        : {
            agent,
            address,
            step: action.open ? (copied ? "copied" : "manual") : copied ? "away" : "manual-away",
          },
    );
  }

  function open(expect: () => void) {
    set({ agent, address, step: state.step === "manual" ? "manual-away" : "away" });
    expect();
  }

  const { step } = state;
  return {
    copy,
    open,
    returned,
    copying: step === "copying",
    showOpen: step === "copied" || step === "manual",
    away: step === "away" || step === "manual-away",
    retry: step === "returned",
    label: "Copy address",
    status: (name: string) =>
      step === "returned"
        ? `${name} isn’t connected yet.`
        : step === "manual" || step === "manual-away"
          ? "Copy was blocked. Select the address and copy it by hand."
          : step === "copied" || step === "away"
            ? "Copied"
            : "",
  };
}

export type AddressSetup = ReturnType<typeof useAddressSetup>;
