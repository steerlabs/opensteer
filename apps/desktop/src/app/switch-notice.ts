import { mainComputerStayedLine, mainComputerWords } from "@opensteer/client/computers";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import type { HomeRead } from "./desktop-activity.js";

/** The Mac's own switch as the menu bar reads it, and whenever the account changes. */
export function followSwitchAway(report: (current: HomeRead | null) => void) {
  let hosted: string | undefined;
  return (snapshot: DeploymentAccessSnapshot, read?: HomeRead | null) => {
    // An account change can join a refresh still reading the previous Home. Tell the listener
    // at once when this Home is no longer ours, and check again when that read arrives.
    const previous = hosted;
    hosted =
      snapshot.account.status === "signed-in" && snapshot.mainComputer?.here === "main"
        ? snapshot.deployments.find((place) => place.onThisComputer)?.id
        : undefined;
    if (read === undefined && hosted === previous) return;
    report(read && read.deploymentId === hosted ? read : null);
  };
}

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
  #previous: { deploymentId: string; stayedAt: string | undefined } | null = null;
  #departedHost: string | undefined;

  constructor(options: SwitchNoticeOptions) {
    this.#options = options;
  }

  /** A switch can start and end between reads. Its Home records when it stayed. */
  observe(deploymentId: string | null, status: MainComputerStatus | null, computer: string): void {
    if (this.#previous?.deploymentId !== deploymentId) this.#previous = null;
    if (!deploymentId || !status) return;
    const previous = this.#previous;
    const stayedAt = status.stayed?.at;
    this.#previous = { deploymentId, stayedAt };
    if (!previous || previous.stayedAt === stayedAt) return;
    const line = mainComputerStayedLine(status, computer);
    if (line) this.#say(deploymentId, line);
  }

  done(deploymentId: string, computer: string | null, departedHost?: string): void {
    // The old Host and the Account can both report the same departure.
    if (departedHost) {
      if (this.#departedHost === departedHost) return;
      this.#departedHost = departedHost;
    }
    this.#previous = null;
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
