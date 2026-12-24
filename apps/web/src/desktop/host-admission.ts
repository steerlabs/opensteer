import { HostTransportError } from "@opensteer/client/connections";
import type { DesktopHomeVerification } from "@opensteer/protocol/desktop";

/** What main verified of the Home as it attached it; unknown parts are left out. */
export interface AdmittedHome {
  readonly capabilities?:
    Exclude<DesktopHomeVerification, string>["capabilities"] | null | undefined;
  readonly currentApiVersion?: number | undefined;
}

/**
 * Holds a client that opened on saved state until main has attached this computer's Host. Until
 * then the Host may be starting, or answering before it knows this window's session, so nothing
 * is asked of it: requests fail as they do when a connection drops, and the socket waits here.
 */
export class HostAdmission {
  readonly admitted: Promise<AdmittedHome>;
  #admit!: (home: AdmittedHome) => void;
  #open = false;

  constructor() {
    this.admitted = new Promise((resolve) => {
      this.#admit = resolve;
    });
  }

  admit(home: AdmittedHome): void {
    this.#open = true;
    this.#admit(home);
  }

  assertAdmitted(): void {
    if (!this.#open) throw new HostTransportError("unreachable");
  }
}
