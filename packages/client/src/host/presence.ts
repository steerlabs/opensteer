import {
  archiveDownloadPresenceAction,
  encodePresenceProof,
  isPhoneDisplayDefinitionId,
  presenceInputDigest,
  presenceRequiredReason,
  type PresenceProof,
} from "@opensteer/core";
import { accessCopy } from "../access/copy.js";
import {
  hostApi,
  AccessChangeSchema,
  IphoneScreenAttachCommandSchema,
  PhoneScreenEnrollmentSchema,
  PhoneScreenTargetSchema,
} from "@opensteer/protocol";
import { HostClientRequestError } from "./client.js";

/**
 * Presence on this side: the Home refuses a command that needs the person present with
 * `presence-required`; this asks the device to prove it (Touch ID, Face ID, the device passcode)
 * and sends the command once more with the proof. It is the one place a client makes one: no
 * screen builds a proof.
 */

/** What the device is asked to sign, and the words its prompt shows. */
export interface PresenceAsk {
  readonly sessionId: string;
  /** The command's type, as the Home will run it. */
  readonly command: string;
  readonly inputDigest: string;
  /** The action in plain words, after "Confirm it's you to …": "remove Tim's iMac". */
  readonly reason: string;
  /**
   * The command itself, for a device that reads it on its own: the Mac app works out the digest
   * and the words from it, with `names` (the device names those words use, as this screen shows
   * them), and lets one Touch ID cover the next few changes to the same device.
   */
  readonly subject?: PresenceSubject & { readonly names: Readonly<Record<string, string>> };
}

/**
 * A device's proof; `cancelled` when the person cancelled the prompt; `unavailable` when this
 * device cannot prompt at all (no device identity, no Touch ID and no password prompt);
 * `signed-in-again` when the person signed in again instead (a Mac without Touch ID), so the
 * Home reads this session as signed in moments ago and the command is sent once more as it was.
 */
export type PresenceAnswer = PresenceProof | "cancelled" | "unavailable" | "signed-in-again";
export type PresenceProver = (ask: PresenceAsk) => Promise<PresenceAnswer>;

/** The person cancelled the prompt: nothing happened, and nothing is shown as an error. */
export class PresenceCancelledError extends Error {
  readonly reason = "presence-cancelled";
  constructor() {
    super("Cancelled.");
    this.name = "PresenceCancelledError";
  }
}

export function isPresenceCancelled(error: unknown): error is PresenceCancelledError {
  return error instanceof PresenceCancelledError;
}

/** The one sentence when this device cannot prove the person present. */
export const presenceSignInAgainMessage = "Sign in again to continue.";

export function signInAgainToContinue(): HostClientRequestError {
  return new HostClientRequestError({
    code: "forbidden",
    reason: presenceRequiredReason,
    status: 403,
    message: presenceSignInAgainMessage,
  });
}

function isPresenceRequired(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly reason?: unknown }).reason === presenceRequiredReason
  );
}

/** A command as the Home runs it: its type and its input. */
export interface PresenceSubject {
  readonly type: string;
  readonly input: Readonly<Record<string, unknown>>;
  /** The person is approving an agent's proposal of it: that always asks. */
  readonly approving?: true;
}

/**
 * The command a proof is for. An approval of an agent's proposal runs the proposal the Home
 * stored, so the proof is for that, read as the Home reads it, and says it is an approval;
 * anything else is itself.
 */
export function presenceSubject(
  command: { readonly type: string } & Readonly<Record<string, unknown>>,
  proposal: (requestId: string) => { readonly type: string; readonly command: unknown } | null,
): PresenceSubject | null {
  if (command.type !== "request.command.approve") return { type: command.type, input: command };
  const stored = proposal(String(command.requestId));
  if (!stored) return null;
  const parsed = hostApi["commands.dispatch"].payload.safeParse({
    ...(stored.command as Record<string, unknown>),
    type: stored.type,
    idempotencyKey: "proposal",
  });
  return parsed.success
    ? {
        type: stored.type,
        input: parsed.data as Readonly<Record<string, unknown>>,
        approving: true,
      }
    : null;
}

/** The action in plain words for the device's prompt. */
export function presenceReason(
  subject: PresenceSubject,
  deviceName: (deviceId: string) => string | null,
): string {
  switch (subject.type) {
    case "machine.revoke": {
      const name = deviceName(String(subject.input.machineId));
      return name ? `remove ${name}` : "remove this device";
    }
    case "session.revoke":
      return "sign out another device";
    case "machine.access.update": {
      const id = subject.input.deviceId ?? subject.input.runnerId;
      const name = id === undefined ? null : deviceName(String(id));
      return name ? `let agents use more on ${name}` : "let agents use more on this device";
    }
    case "mainComputer.change.start": {
      const target = subject.input.target as
        | { readonly kind: "device"; readonly deviceId: string }
        | { readonly kind: "cloud-computer" }
        | undefined;
      const name = target?.kind === "device" ? deviceName(target.deviceId) : null;
      return target?.kind === "cloud-computer"
        ? "move Opensteer to your Cloud Computer"
        : name
          ? `move Opensteer to ${name}`
          : "move Opensteer";
    }
    case "connection.token.create":
      return "show an agent's access token";
    case "connection.authorize":
      return "connect an agent";
    case "connection.update":
      return "let an agent do more";
    case "channel.chat.create":
      return "start a chat others can write in";
    case "integration.computer.setup.set": {
      const setup = fields(subject.input.input);
      if (!isPhoneDisplayDefinitionId(setup.definitionId)) return "let agents use an app";
      const id = setup.deviceId ?? setup.runnerId;
      return useScreen(typeof id === "string" ? deviceName(id) : null);
    }
    case "integration.computer.setup.respond":
    case "integration.grant.create":
    // Answering a Request asks only when allowing an agent's ask for an app's data.
    case "request.respond":
      return "let agents use an app";
    case "access.set": {
      const change = AccessChangeSchema.safeParse(subject.input.change).data;
      if (change?.kind === "plugin") return accessCopy.confirmPlugin;
      if (change?.kind === "screen") return useScreen(deviceName(change.deviceId));
      return accessCopy.confirmMore(change ? deviceName(change.deviceId) : null);
    }
    case "iphone.screen.attach": {
      const target = IphoneScreenAttachCommandSchema.shape.target.safeParse(
        subject.input.target,
      ).data;
      return addScreenControl(
        target?.kind === "new" ? target.name : target ? deviceName(target.deviceId) : null,
      );
    }
    case "phone.screen.attach": {
      const target = PhoneScreenTargetSchema.safeParse(subject.input.target).data;
      return addScreenControl(target?.kind === "phone" ? deviceName(target.deviceId) : null);
    }
    case "plugins.access.set":
      return accessCopy.confirmPlugin;
    case archiveDownloadPresenceAction:
      return "download a copy of your Opensteer";
    case "runner.enrollment.createLocal":
      return "add a computer";
    case "runner.enrollment.createPhone": {
      const screen = PhoneScreenEnrollmentSchema.safeParse(subject.input.screen).data;
      if (!screen) return "add a phone";
      // A new phone takes the name it is added with.
      const { name } = subject.input;
      return addScreenControl(
        screen.target.kind === "phone"
          ? deviceName(screen.target.deviceId)
          : typeof name === "string"
            ? name
            : null,
      );
    }
    default:
      return "continue";
  }
}

const useScreen = (phone: string | null) =>
  phone ? `let agents use ${phone}'s screen` : "let agents use a phone's screen";
const addScreenControl = (phone: string | null) =>
  phone ? `add screen control to ${phone}` : "add screen control to a phone";

function fields(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

/**
 * Sends a command; if the Home asks for the person present, asks this device to prove it and
 * sends it once more with the proof. Cancelling the prompt ends it quietly
 * (`PresenceCancelledError`); a device that cannot prompt, or a proof refused again, says
 * "Sign in again to continue."
 */
export async function sendWithPresence<T>(input: {
  readonly sessionId: string | null;
  readonly prover: PresenceProver | undefined;
  readonly subject: () => PresenceSubject | null;
  /** A device's name as this screen shows it, for the prompt's words. */
  readonly deviceName?: (deviceId: string) => string | null;
  readonly send: (presence?: string) => Promise<T>;
}): Promise<T> {
  try {
    return await input.send();
  } catch (error) {
    if (!isPresenceRequired(error)) throw error;
  }
  const subject = input.subject();
  if (!input.prover || !input.sessionId || !subject) throw signInAgainToContinue();
  // The names the words use go with the command, so a device that words it itself says the same.
  const names = new Map<string, string>();
  const reason = presenceReason(subject, (deviceId) => {
    const name = input.deviceName?.(deviceId) || null;
    if (name) names.set(deviceId, name);
    return name;
  });
  const answer = await input.prover({
    sessionId: input.sessionId,
    command: subject.type,
    inputDigest: presenceInputDigest(subject.input),
    reason,
    subject: { ...subject, names: Object.fromEntries(names) },
  });
  if (answer === "cancelled") throw new PresenceCancelledError();
  if (answer === "unavailable") throw signInAgainToContinue();
  try {
    return await input.send(answer === "signed-in-again" ? undefined : encodePresenceProof(answer));
  } catch (error) {
    if (isPresenceRequired(error)) throw signInAgainToContinue();
    throw error;
  }
}
