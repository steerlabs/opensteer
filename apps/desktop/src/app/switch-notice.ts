import { mainComputerStayedLine, mainComputerWords } from "@opensteer/client/computers";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";

interface SwitchNoticeOptions {
  /** Notifications of that Opensteer are on here. */
  readonly enabled: (deploymentId: string) => boolean;
  readonly looking: () => boolean;
  readonly show: (title: string) => void;
}

/**
 * One notification about a switch, for someone who isn't looking at Opensteer: that it is done, on
 * the computer Opensteer left and on the one it came to, or that it stayed. One the person stopped
 * says nothing.
 */
export class SwitchNotice {
  readonly #options: SwitchNoticeOptions;
  #switching = false;

  constructor(options: SwitchNoticeOptions) {
    this.#options = options;
  }

  /** What this computer's own Opensteer says of a switch away; null when it could not be read. */
  observe(deploymentId: string, status: MainComputerStatus | null, computer: string): void {
    if (!status) return;
    const line = this.#switching ? mainComputerStayedLine(status, computer) : null;
    this.#switching = status.change !== null;
    if (line) this.#say(deploymentId, line);
  }

  done(deploymentId: string, computer: string | null): void {
    this.#switching = false;
    this.#say(
      deploymentId,
      mainComputerWords("switch.done", {
        computer: computer ?? mainComputerWords("target.unknown"),
      }),
    );
  }

  #say(deploymentId: string, title: string): void {
    if (this.#options.enabled(deploymentId) && !this.#options.looking()) this.#options.show(title);
  }
}
