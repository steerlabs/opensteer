import type { CloudComputerAccount } from "@opensteer/client/connections";
import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { useMemo } from "react";
import { useShell } from "./app-shell.js";

const accounts = new WeakMap<OpensteerDesktopBridge, CloudComputerAccount>();

/**
 * The person's Cloud Computers through the Account this app is signed in to: main's
 * Account client on desktop. A browser tab holds no Account credential, so it has none
 * and sends the person to the Opensteer website instead.
 */
export function useCloudComputerAccount(): CloudComputerAccount | null {
  const { desktopBridge } = useShell();
  return useMemo(() => cloudComputerAccountFor(desktopBridge), [desktopBridge]);
}

/** The one Cloud Computer account for a desktop bridge, so every screen shares its read. */
export function cloudComputerAccountFor(
  desktopBridge: OpensteerDesktopBridge | null | undefined,
): CloudComputerAccount | null {
  if (!desktopBridge?.cloudComputerRead || !desktopBridge.cloudComputerAct) return null;
  let account = accounts.get(desktopBridge);
  if (!account) {
    const read = desktopBridge.cloudComputerRead.bind(desktopBridge);
    const act = desktopBridge.cloudComputerAct.bind(desktopBridge);
    account = { read, act };
    accounts.set(desktopBridge, account);
  }
  return account;
}
