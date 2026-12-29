import {
  ChannelOwnerLinkSchema,
  ChromePairingSchema,
  HarnessSignInProposalSchema,
  InterfaceChoiceSchema,
  IphoneScreenAttachProposalSchema,
  PluginLinkProposalSchema,
  PluginWebhookProposalSchema,
} from "@opensteer/protocol";
import type { HostClient, ReviewedRequest } from "./client.js";
import { mutationIdempotencyKey } from "./host-session-client.js";
import { agentAskAnswers } from "./agent-ask.js";
import {
  commandAgentStatus,
  commandRequestAnswers,
  commandRequestReportedFailure,
  commandStartedWork,
  type CommandRequestPart,
  type Request,
} from "@opensteer/core";
import {
  alsoCoversWords,
  commandFieldLabel,
  commandReviewRows,
  homeWords,
  outsideProse,
  quotedName,
  type CommandReviewRow,
} from "@opensteer/protocol/command-review";
import { accessModeOptions } from "./access-modes.js";
import { conversationTimeLabel } from "./conversation-presentation.js";
import { HostClientRequestError, requestDecision, type RequestView } from "./client.js";

/**
 * A Home command an agent proposed, as the person reviews it on any client: the Home's sentence,
 * who asked, the agent's own words kept apart, and the change itself, every argument whole as
 * typed data, each string from outside the Home escaped so what is shown is what is there. Web and
 * the phone both show this, so neither can show a proposal differently.
 */

export type CommandRequestState =
  | "pending"
  | "running"
  | "done"
  | "refused"
  | "unknown"
  | "declined"
  | "person-says-done"
  | "done-by-person"
  | "closed";

/**
 * How long Approve stays inert after a card, or a new revision of one, appears: longer than a
 * double click and a tap timed to land as a card swaps in, short enough not to be felt.
 */
export const commandApproveArmMs = 1_000;

/** A row as the card shows it: with the product's words for a mode or a reach beside its value. */
export interface CommandRequestRow extends CommandReviewRow {
  readonly meaning: string | null;
}

const pairingGoal = IphoneScreenAttachProposalSchema.omit({ idempotencyKey: true });
const signInGoal = HarnessSignInProposalSchema.omit({ idempotencyKey: true });
const interfaceGoal = InterfaceChoiceSchema.omit({ idempotencyKey: true });
const webhookGoal = PluginWebhookProposalSchema.omit({ idempotencyKey: true });
const pluginGoal = PluginLinkProposalSchema.omit({ idempotencyKey: true });
const chromeGoal = ChromePairingSchema.omit({ idempotencyKey: true });
const chatGoal = ChannelOwnerLinkSchema.omit({ idempotencyKey: true });

/** Actions are parsed from the Home's structured goal, never from agent prose.
 * A malformed or older goal must not fall through to a generic Allow button. */
function personalAction(part: CommandRequestPart) {
  switch (part.type) {
    case "plugins.webhook.setup.complete": {
      const { revision: _revision, state: _state, secret: _secret, ...goal } = part.command;
      return {
        action: webhookGoal.safeParse(goal).data,
        needs: "Webhook setup",
        heading: "Requested webhook",
        line: "Finish setup with the provider. Opensteer will check when this webhook is active.",
        continues: "The task continues when the webhook is active.",
      };
    }
    case "plugins.account.link": {
      const { accountId: _accountId, consent: _consent, ...goal } = part.command;
      return {
        action: pluginGoal.safeParse(goal).data,
        needs: "Your account review",
        heading: "Requested plugin account",
        line: "Choose the account and review the plugin’s access before linking it.",
        continues: "Linking an account continues the task.",
      };
    }
    case "channel.me.link":
      return {
        action: chatGoal.safeParse(part.command).data,
        needs: "Your chat identity",
        heading: "Requested chat account",
        line: "Get a one-time code and send it from your own account in a direct message to the account shown here.",
        continues: "Confirming your identity continues the task.",
      };
    case "browser.source.pair":
      return {
        action: chromeGoal.safeParse(part.command).data,
        needs: "Your Chrome profile",
        heading: "Requested Chrome profile",
        line: "Open this request on the computer with the Chrome profile you want to pair.",
        continues: "Pairing Chrome continues the task.",
      };
    case "iphone.screen.attach": {
      const action = pairingGoal.safeParse(part.command).data;
      const mac = part.notes?.find((note) => note.path === "/driverRunnerId")?.name;
      return {
        action,
        needs: `The iPhone and ${mac ? outsideProse(mac) : "the requested Mac"}`,
        heading: "Requested pairing",
        line: "Open this request on the selected Mac and choose Add this Mac. Have your iPhone and a USB cable ready.",
        continues: "Pairing this Mac continues the task.",
      };
    }
    case "harness.authentication.begin": {
      // Previous versions carried a method. Only the person's current client
      // can choose an available method. No stale choice is executed.
      const { methodId: _methodId, ...goal } = part.command;
      return {
        action: signInGoal.safeParse(goal).data,
        needs: "Your sign-in",
        heading: "Requested account",
        line: "Sign in on your device. This request stays open until Opensteer can verify the account.",
        continues: "Signing in continues the task.",
      };
    }
    case "ui.activate":
      return {
        action: interfaceGoal.safeParse(part.command).data,
        needs: "Your choice",
        heading: "Requested interface",
        line: "Only you can switch interfaces.",
        continues: "Switching interfaces continues the task.",
      };
    default:
      return null;
  }
}

export type PersonalCommandAction = NonNullable<
  NonNullable<ReturnType<typeof personalAction>>["action"]
>;

/** Keep the one-time challenge local to this view. Sending it to the owner
 * does not complete the request. The chat service verifies the reply. */
export function chatLinkAction(
  client: Pick<HostClient, "dispatch">,
  goal: Extract<PersonalCommandAction, { type: "channel.me.link" }>,
  show: (line: string) => void,
) {
  return {
    label: "get a chat code",
    done: "code ready",
    happened: "a code was created",
    execute: async () => {
      const result = await client.dispatch({
        ...goal,
        idempotencyKey: mutationIdempotencyKey("channel-me-link"),
      });
      if (result.type !== goal.type) throw new Error("Channel command mismatch.");
      const time = new Date(result.expiresAt).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      });
      show(`Send ${result.code} in a direct message before ${time}.`);
    },
  };
}

export interface CommandRequestView {
  readonly requestId: string;
  /** The Request as the person reviews it: its id and revision. A new revision is a new card. */
  readonly identity: string;
  /** The change in the Home's words: the card's heading. */
  readonly sentence: string;
  /** Who asked, as the Home names it, and for which connected agent when it works for one. */
  readonly askedBy: string;
  /** How long ago it was asked, in plain words; null when the Request does not say. */
  readonly asked: string | null;
  /** What approving leads to for whoever asked, true whether or not its turn has ended. */
  readonly next: string | null;
  /** What it gives to whom, in the Home's words, when it widens something. */
  readonly gives: string | null;
  /** The agent's own reason, labelled as its words and never as the Home's. */
  readonly agentWords: { readonly label: string; readonly text: string } | null;
  /** The rest of the change in the Home's own words, a line each. */
  readonly lines: readonly string[];
  /** Whom else a change of access is for. */
  readonly covers: string | null;
  /** Over the rows: they are the agent's proposal, shown exactly. Null without any. */
  readonly rowsHeading: string | null;
  /** Every argument the words don't already say, in order; a heading has no value. */
  readonly rows: readonly CommandRequestRow[];
  /**
   * A command that carries a value only the person types is never approved here: they do it on
   * its own screen, then say so. What it needs, and that screen where one exists.
   */
  readonly personOnly: {
    readonly needs: string;
    readonly action?: PersonalCommandAction;
    readonly screen: { readonly id: string; readonly label: string } | null;
  } | null;
  /**
   * Something only the person does in Opensteer, such as signing in or pairing Chrome: a short
   * notice with its one action, never a proposal to review. The action's own screen shows the rest.
   */
  readonly notice: boolean;
  readonly state: CommandRequestState;
  /** What the buttons do while it waits; what became of it after. */
  readonly line: string;
  readonly approve: { readonly label: string } | null;
  readonly doneMyself: { readonly label: string } | null;
  readonly decline: { readonly label: string } | null;
}

export const commandRequestWords = {
  approve: agentAskAnswers.allow,
  decline: agentAskAnswers.notNow,
  doneMyself: "I did it myself",
  pending: "Allow does exactly what is shown, once. Not now tells the agent no.",
  personOnly:
    "It needs something only you type, so it is not allowed here. Do it yourself on its own screen, then say so here, or choose Not now.",
  noScreen:
    "It needs something only you type, and no screen in Opensteer takes it here, so you can only say Not now.",
  running: "Allowed. It is running now.",
  done: "Allowed and done.",
  refused: "Allowed, but Opensteer refused it, so nothing changed.",
  unknown:
    "Allowed, but Opensteer cannot tell whether it happened. It will not run it again; check it before it is done again.",
  declined: "Not now. The agent was told no.",
  "person-says-done":
    "You said you did it yourself. The agent was told what you said; nothing here shows that it happened.",
  "done-by-person":
    "You did it yourself in Opensteer. The agent was told, and its proposal did not run.",
  closed: "This ask closed before it was answered, so nothing changed.",
  continuesTask: "Allowing it continues the task, even after the agent's turn has ended.",
  agentLooks: "The connected agent sees your answer the next time it looks.",
  firingOwn: "Allowing it does this now; nothing else follows from it.",
  now: "Now",
  needs: "Needs",
  more: "More below. Scroll to the end to allow.",
  arming: "Allow is ready in a moment, so a click meant for something else cannot allow this.",
} as const;

/**
 * Why the Home refused an approval, where it says why: the card's own sentence for each reason,
 * so a screen shows the reason without reading the failure itself. Null for anything else, which
 * the screen's usual feedback says.
 */
const approvalRefusals: Readonly<Record<string, string>> = {
  "request-changed": "This changed since you read it. Look at it again before allowing.",
  "command-changed":
    "This proposal no longer reads as a command Opensteer runs, so it cannot be allowed.",
  "proposer-gone": "The agent that asked can no longer ask for this, so its Request closed.",
  "command-needs-person-screen":
    "This needs something only you type. Do it on its own screen in Opensteer.",
};

export interface CommandApprovalRefusal {
  readonly reason: string;
  readonly words: string;
}
export function commandApprovalRefusal(error: unknown): CommandApprovalRefusal | null {
  if (!(error instanceof HostClientRequestError) || !error.reason) return null;
  const words = Object.hasOwn(approvalRefusals, error.reason)
    ? approvalRefusals[error.reason]
    : undefined;
  return words ? { reason: error.reason, words } : null;
}

/** The screens that perform a command, by the Home's name for each. */
const screenLabels: Readonly<Record<string, string>> = {
  "account-link": "Account",
  "add-device": "Devices",
  "ai-engines": "AI engines",
  automation: "Automations",
  "automation-secrets": "the automation's Secrets",
  "browser-profiles": "Browser profiles",
  chrome: "Chrome",
  "connected-agent": "Connected agents",
  "device-access": "Devices",
  "device-apps": "Devices",
  "general-settings": "General settings",
  messaging: "Messaging",
  plugin: "Plugins",
  "remote-access": "Opensteer account",
  tabs: "Tabs",
  "task-settings": "Task settings",
};

/** The product's words for the values a person reads as settings: a mode, a reach. */
function meaningOf(path: string, value: string | null): string | null {
  if (value === null) return null;
  const key = path.split("/").at(-1);
  if (key === "accessMode" || key === "mode") {
    const option = accessModeOptions.find(({ mode }) => JSON.stringify(mode) === value);
    return option ? option.label : null;
  }
  if (key === "scope")
    return value === '"everything"'
      ? "Everything"
      : value === '"selected"'
        ? "Only what is chosen"
        : null;
  return null;
}

/** "connected today 3:29 PM": how a person tells two things of one name apart. */
function sinceWords(since: NonNullable<CommandReviewRow["since"]>, now: number): string {
  const at = conversationTimeLabel(Date.parse(since.at), now);
  return `${since.did} ${at.replace(/^(?:Today|Yesterday)/u, (day) => day.toLowerCase())}`;
}

/** A line of the Home's words: over a list, in one, under an entry of one, or by itself. */
export interface CommandCardLine {
  readonly text: string;
  readonly look: "heading" | "item" | "under" | "plain";
}

/**
 * The Home's words as a card draws them, in order. A list's entries are marked in the text itself,
 * so that any app can show the lines as they are; one beside a list is its heading, or closes it.
 */
export function commandCardLines(
  view: Pick<CommandRequestView, "lines"> & Partial<Pick<CommandRequestView, "covers" | "gives">>,
): readonly CommandCardLine[] {
  const lines = view.gives ? [view.gives, ...view.lines] : view.lines;
  const listed = (line: string | undefined) => /^[•–] /u.test(line ?? "");
  const drawn = lines.map((text, index): CommandCardLine => ({
    text,
    look: text.startsWith("• ")
      ? "item"
      : text.startsWith("– ")
        ? "under"
        : listed(lines[index - 1]) || listed(lines[index + 1])
          ? "heading"
          : "plain",
  }));
  return view.covers ? [...drawn, { text: view.covers, look: "plain" }] : drawn;
}

function who(proposer: CommandRequestPart["proposer"]): string {
  return proposer.kind === "connection" ? "the connected agent" : "the agent";
}

function askedBy(proposer: CommandRequestPart["proposer"]): string {
  // As the Home names it on the card's own title; a Run or automation working for a connected
  // agent says which, by the name the person gave it (outside text, quoted and cleaned).
  const name = `${who(proposer)} ${quotedName(proposer.name)}`;
  const working =
    proposer.kind !== "connection" && proposer.connectionId
      ? `, working for the connected agent ${quotedName(proposer.connectionName ?? "A connected agent")}`
      : "";
  return proposer.taskTitle
    ? `Asked by ${name}${working}, in its task ${quotedName(proposer.taskTitle)}`
    : `Asked by ${name}${working}`;
}

/** How long ago, in plain words: a card left for hours says so. */
export function commandAskedAgo(createdAt: string | Date, now: number = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - new Date(createdAt).getTime()) / 60_000));
  const ago = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"} ago`;
  if (minutes < 1) return "Asked just now";
  if (minutes < 60) return `Asked ${ago(minutes, "minute")}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Asked ${ago(hours, "hour")}`;
  return `Asked ${ago(Math.floor(hours / 24), "day")}`;
}

function capital(text: string): string {
  return `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

function stateOf(
  request: Pick<Request, "status" | "command"> & {
    readonly response?: Request["response"] | undefined;
  },
): CommandRequestState {
  switch (commandAgentStatus(request)) {
    case "pending":
      return "pending";
    case "approved-done":
      return "done";
    case "approved-failed":
      return "refused";
    case "approved-unknown":
      return "unknown";
    case "approved-running":
      return "running";
    case "declined":
      return "declined";
    case "person-says-done":
      return "person-says-done";
    case "done-by-person":
      return "done-by-person";
    default:
      return "closed";
  }
}

/** The card for a command Request, or null for any other Request. */
export function commandRequestView(
  request: Pick<Request, "id" | "status" | "command"> & {
    readonly response?: Request["response"] | undefined;
    readonly reviewedRevision?: string | undefined;
    readonly createdAt?: string | undefined;
  },
  now: number = Date.now(),
): CommandRequestView | null {
  const part = request.command;
  if (!part) return null;
  const state = stateOf(request);
  const pending = state === "pending";
  const reportedOutcome =
    state === "refused"
      ? commandRequestReportedFailure(part.outcome)
      : part.outcome?.status === "unknown"
        ? part.outcome.progress?.message
        : state === "done"
          ? commandStartedWork(part.type)
          : undefined;
  const personal = personalAction(part);
  // Each value the Home said in words is not shown again as data; any other always is.
  const rows = commandReviewRows(part.command, part.notes, part.words?.paths).map((row) => ({
    ...row,
    name: row.name && row.since ? `${row.name}, ${sinceWords(row.since, now)}` : row.name,
    meaning: meaningOf(row.path, row.value),
  }));
  const personOnly: CommandRequestView["personOnly"] = personal
    ? {
        needs: personal.needs,
        screen: null,
        ...(personal.action ? { action: personal.action } : {}),
      }
    : part.secretPaths.length > 0
      ? {
          needs: part.secretPaths
            .map((path) => path.split(".").map(commandFieldLabel).join(" › "))
            .join(", "),
          screen: part.editor
            ? {
                id: part.editor.screen,
                label: screenLabels[part.editor.screen] ?? commandFieldLabel(part.editor.screen),
              }
            : null,
        }
      : null;
  return {
    requestId: request.id,
    identity: `${request.id}:${request.reviewedRevision ?? ""}`,
    sentence: homeWords(part.sentence ?? part.summary),
    askedBy: askedBy(part.proposer),
    asked: request.createdAt ? commandAskedAgo(request.createdAt, now) : null,
    // What is true for whoever asked: a Run's task continues; a connected agent looks again; an
    // automation's firing asked with no Run to resume, so approving only does it.
    next:
      !pending || part.resumeTask === false
        ? null
        : part.proposer.kind === "connection"
          ? commandRequestWords.agentLooks
          : personal
            ? part.proposer.kind === "run"
              ? personal.continues
              : null
            : part.proposer.kind === "program"
              ? commandRequestWords.firingOwn
              : commandRequestWords.continuesTask,
    // Signing in is the whole of what it gives; the account is chosen on the sign-in screen.
    gives:
      part.gives === null || part.type === "harness.authentication.begin"
        ? null
        : homeWords(part.gives),
    agentWords: part.agentReason
      ? {
          label: `${capital(who(part.proposer))} says (its own words, not checked by Opensteer)`,
          text: outsideProse(part.agentReason),
        }
      : null,
    lines: (part.words?.lines ?? []).map(homeWords),
    covers: alsoCoversWords((part.alsoCovers ?? []).map(homeWords)),
    rowsHeading: !rows.length
      ? null
      : personal
        ? personal.heading
        : `Proposed by ${who(part.proposer)} ${quotedName(part.proposer.name)}, exactly as it would run`,
    rows,
    personOnly,
    notice: personal !== null,
    state,
    line:
      pending && personal
        ? personal.action
          ? personal.line
          : "This request is out of date. Choose Not now and ask the agent to try again."
        : pending && personOnly
          ? personOnly.screen
            ? commandRequestWords.personOnly
            : commandRequestWords.noScreen
          : reportedOutcome
            ? outsideProse(reportedOutcome)
            : commandRequestWords[state],
    approve: pending && !personOnly ? { label: commandRequestWords.approve } : null,
    doneMyself: pending && personOnly?.screen ? { label: commandRequestWords.doneMyself } : null,
    decline: pending ? { label: commandRequestWords.decline } : null,
  };
}

/**
 * The approval's own key, one per Request and reviewed revision: an approval sent again after a
 * lost answer, even from a card shown again, is the same approval and reads back its outcome.
 */
export function commandApprovalKey(request: Pick<RequestView, "id" | "reviewedRevision">): string {
  return `command-approve:${request.id}:${request.reviewedRevision ?? ""}`;
}

/**
 * The person's approval: the Request and the revision they reviewed. The Home runs the proposal
 * it stored, exactly; it refuses any that carries a value only the person types.
 */
export function commandApproval(
  request: Pick<ReviewedRequest, "id" | "reviewedRevision" | "command">,
) {
  if (!request.command) throw new Error("Not a command Request.");
  return {
    type: "request.command.approve" as const,
    ...requestDecision(request),
    idempotencyKey: commandApprovalKey(request),
  };
}

function answer(
  request: Pick<ReviewedRequest, "id" | "reviewedRevision">,
  idempotencyKey: string,
  value: string,
) {
  return {
    type: "request.respond" as const,
    ...requestDecision(request),
    idempotencyKey,
    response: { kind: "form" as const, answers: { [commandRequestAnswers.field]: [value] } },
  };
}

/** The person's decline: any answer to a command Request declines it, as it always has. */
export function commandDecline(
  request: Pick<ReviewedRequest, "id" | "reviewedRevision">,
  idempotencyKey: string,
) {
  return answer(request, idempotencyKey, commandRequestAnswers.decline);
}

/** The person says they did it themselves on its own screen: the proposal itself never runs. */
export function commandDoneMyself(
  request: Pick<ReviewedRequest, "id" | "reviewedRevision">,
  idempotencyKey: string,
) {
  return answer(request, idempotencyKey, commandRequestAnswers.doneMyself);
}
