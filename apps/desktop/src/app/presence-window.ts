import { hostApi } from "@opensteer/protocol";
import type {
  DeploymentAccessSnapshot,
  DesktopPresenceProveInput,
} from "@opensteer/protocol/desktop";

/**
 * One Touch ID covers the next few changes the person makes to the same device, so setting up a
 * phone asks once, not at every switch: until three minutes pass without such a change, and ten
 * minutes after the Touch ID at most. Each change is still signed on its own, for exactly that
 * command and input, and the Home checks it as ever.
 */
export const presenceWindowIdleMs = 3 * 60_000;
export const presenceWindowLongestMs = 10 * 60_000;

/** Changes the window may cover: the window's own session, and the one device they name. */
export interface PresenceWindowScope {
  readonly deploymentId: string;
  readonly sessionId: string;
  /** `presenceWindowDevice` of the command. */
  readonly device: string;
}

/**
 * The one device a command changes, read from the command itself, when a Touch ID for it may
 * cover the next changes to that device; null for anything else. Only what is listed here is ever
 * covered: removing a device, signing out a session, moving Opensteer, agents' connections and
 * their tokens, plugins, chats others can write in, downloading everything, adding a new device,
 * and answering an agent (a Request, a proposal the person approves, a review of its ask) always
 * ask. A device named by its Runner is a scope of its own, never the same as its device's.
 */
export function presenceWindowDevice(
  subject: NonNullable<DesktopPresenceProveInput["subject"]>,
): string | null {
  if (subject.approving) return null;
  const parsed = hostApi["commands.dispatch"].payload.safeParse({
    ...subject.input,
    type: subject.type,
  });
  if (!parsed.success) return null;
  const command = parsed.data;
  switch (command.type) {
    case "access.set":
      return command.change.kind === "plugin" ? null : `device:${command.change.deviceId}`;
    case "machine.access.update":
      if ("runnerId" in command) return `runner:${command.runnerId}`;
      return command.requestReview ? null : `device:${command.deviceId}`;
    case "integration.computer.setup.set":
      return "deviceId" in command.input
        ? `device:${command.input.deviceId}`
        : `runner:${command.input.runnerId}`;
    case "iphone.screen.attach":
      return command.target.kind === "new" ? null : `device:${command.target.deviceId}`;
    case "phone.screen.attach":
      return command.target.kind === "phone" ? `device:${command.target.deviceId}` : null;
    case "runner.enrollment.createPhone":
      return command.screen?.target.kind === "phone"
        ? `device:${command.screen.target.deviceId}`
        : null;
    default:
      return null;
  }
}

/**
 * The one window this Mac keeps open, in main: the last Touch ID's scope, and when it was given
 * and last covered a change. A Touch ID for another scope moves it there.
 */
export class PresenceWindow {
  readonly #now: () => number;
  #open: { readonly key: string; readonly confirmedAt: number; usedAt: number } | null = null;
  /** Counts clears, so a Touch ID that was showing when one happened opens nothing. */
  #clears = 0;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Whether a Touch ID still covers a change to this scope; covering it counts as a use. */
  covers(scope: PresenceWindowScope): boolean {
    const open = this.#open;
    if (!open || open.key !== scopeKey(scope)) return false;
    const at = this.#now();
    // A clock that went back reads as expired: covering too long is the one mistake to avoid.
    if (
      at < open.usedAt ||
      at - open.usedAt >= presenceWindowIdleMs ||
      at - open.confirmedAt >= presenceWindowLongestMs
    ) {
      this.#open = null;
      return false;
    }
    open.usedAt = at;
    return true;
  }

  /**
   * Asks with `prompt` about a change to this scope. A Touch ID opens the window there, unless it
   * was cleared while the prompt showed (the screen locked meanwhile, say).
   */
  async confirm<Answer extends string>(
    scope: PresenceWindowScope,
    prompt: () => Promise<Answer>,
  ): Promise<Answer> {
    const clears = this.#clears;
    const answer = await prompt();
    if (answer === "confirmed" && clears === this.#clears) {
      const at = this.#now();
      this.#open = { key: scopeKey(scope), confirmedAt: at, usedAt: at };
    }
    return answer;
  }

  clear(): void {
    this.#clears += 1;
    this.#open = null;
  }
}

function scopeKey(scope: PresenceWindowScope): string {
  return JSON.stringify([scope.deploymentId, scope.sessionId, scope.device]);
}

/** The power events after which someone other than the person may be at this Mac. */
const awayEvents = ["lock-screen", "suspend", "user-did-resign-active"] as const;

/**
 * Shuts the window whenever someone other than the person may be at this Mac (the screen locks,
 * the Mac sleeps, another user switches in), when the app quits, and when the person signs out
 * or opens another Opensteer.
 */
export function shutPresenceWindowOn(
  window: Pick<PresenceWindow, "clear">,
  sources: {
    readonly power: NodeJS.EventEmitter;
    readonly access: {
      snapshot(): DeploymentAccessSnapshot;
      subscribe(listener: (snapshot: DeploymentAccessSnapshot) => void): () => void;
    };
    readonly quit: AbortSignal;
  },
): void {
  const clear = () => window.clear();
  for (const event of awayEvents) sources.power.on(event, clear);
  let standing = signedIn(sources.access.snapshot());
  const detach = sources.access.subscribe((snapshot) => {
    const next = signedIn(snapshot);
    if (next === standing) return;
    standing = next;
    clear();
  });
  sources.quit.addEventListener(
    "abort",
    () => {
      clear();
      detach();
      for (const event of awayEvents) sources.power.off(event, clear);
    },
    { once: true },
  );
}

/** Who is signed in here, to which Opensteer: any change of it shuts the window. */
function signedIn(snapshot: DeploymentAccessSnapshot): string {
  const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
  return JSON.stringify([
    snapshot.account.status === "signed-in" ? (snapshot.account.subject ?? "") : null,
    snapshot.selectedDeploymentId,
    selected?.status === "needs-sign-in",
  ]);
}
