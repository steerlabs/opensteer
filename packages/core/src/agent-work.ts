import { outsideName } from "@opensteer/shared/outsideName";
import { DeviceThingSchema } from "./device-thing.js";
import { z } from "zod";
import {
  AgentGrantAppIdentitySchema,
  AgentGrantAppIdentityViewSchema,
  AgentGrantPluginTargetSchema,
  AgentGrantPluginTargetViewSchema,
} from "./agent-grants.js";
import { DeviceIdSchema } from "./devices.js";
import {
  AgentConnectionIdSchema,
  AgentOperationIdSchema,
  RequestIdSchema,
  TabIdSchema,
} from "./ids.js";
import { ThreadAccessModeSchema } from "./models.js";
import { AgentOperationEndingSchema } from "./agent-operation-endings.js";

/**
 * How long a connected agent's direct work stays open with nothing running: long enough for its
 * own thinking between calls. After it, the Home lets go of what the work holds.
 */
export const agentWorkIdleMs = 15 * 60_000;
/** How long a direct call waits for a person's decision before it returns pending. */
export const agentOperationHoldMs = 25_000;

/** A concrete thing an operation touches, exactly as the grant names it. */
export const AgentGrantTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("browser-profile"), profileId: z.string().min(1).max(255) }),
  z.strictObject({
    kind: z.literal("device-thing"),
    thing: DeviceThingSchema,
    deviceId: DeviceIdSchema,
    app: AgentGrantAppIdentitySchema.optional(),
  }),
  z.strictObject({ kind: z.literal("plugin"), target: AgentGrantPluginTargetSchema }),
  z.strictObject({ kind: z.literal("device") }),
]);

/** The target and the names the Home resolved to describe it to a person. */
export const AgentOperationTargetSchema = z.strictObject({
  grant: AgentGrantTargetSchema,
  /** The installation ID for a Runner server. Its first installation keeps the canonical plugin ID. */
  serverId: z.string().min(1).max(255).optional(),
  name: z.string().min(1).max(255),
  untrustedTitle: z.string().max(1024).optional(),
  device: z.strictObject({ id: DeviceIdSchema, name: z.string().min(1).max(255) }).nullable(),
});
export type AgentOperationTarget = z.infer<typeof AgentOperationTargetSchema>;

const [profileTarget, appTarget, pluginTarget, deviceTarget] = AgentGrantTargetSchema.options;
const AgentGrantTargetViewSchema = z.discriminatedUnion("kind", [
  z.object(profileTarget.shape),
  z.object({ ...appTarget.shape, app: AgentGrantAppIdentityViewSchema.optional() }),
  z.object({ ...pluginTarget.shape, target: AgentGrantPluginTargetViewSchema }),
  z.object(deviceTarget.shape),
]);
export const AgentOperationTargetViewSchema = z.object({
  ...AgentOperationTargetSchema.shape,
  grant: AgentGrantTargetViewSchema,
  device: z.object(AgentOperationTargetSchema.shape.device.unwrap().shape).nullable(),
});

export const AgentOperationStateSchema = z.enum([
  "admitted",
  "pending",
  "approved",
  "refused",
  "handed-off",
  "completed",
  "failed",
  "unknown",
]);
export type AgentOperationState = z.infer<typeof AgentOperationStateSchema>;
export const AgentOperationOutcomeSchema = z.enum(["completed", "failed", "refused", "unknown"]);
export type AgentOperationOutcome = z.infer<typeof AgentOperationOutcomeSchema>;

/** Who allowed an operation, or why it was refused. */
export const AgentOperationDecisionSchema = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("structural-read") }),
  z.strictObject({ by: z.literal("full-access") }),
  z.strictObject({ by: z.literal("reviewer") }),
  z.strictObject({ by: z.literal("person"), requestId: RequestIdSchema }),
  z.strictObject({
    by: z.literal("refused"),
    reason: z.enum(["person", "authority", "changed", "stopped"]),
    message: z.string().min(1).max(500),
  }),
]);
export type AgentOperationDecision = z.infer<typeof AgentOperationDecisionSchema>;

const AgentOperationDecisionViewSchema = z.discriminatedUnion("by", [
  z.object(AgentOperationDecisionSchema.options[0].shape),
  z.object(AgentOperationDecisionSchema.options[1].shape),
  z.object(AgentOperationDecisionSchema.options[2].shape),
  z.object(AgentOperationDecisionSchema.options[3].shape),
  z.object(AgentOperationDecisionSchema.options[4].shape),
]);

/** The longest failure line an operation's view carries, as a native step's error line. */
export const agentOperationFailureMaxLength = 240;

/**
 * Why an operation failed, or what was lost when its outcome is unknown, as one line the Home
 * cleaned and bounded. `home`: the Home's own sentence. `work`: the first line of the error the
 * work itself returned (a script's exception, an app that would not do what was asked). That
 * line can quote a page, an app or the agent, so it is drawn as text from outside, never as
 * Opensteer's words.
 */
export const AgentOperationFailureSchema = z.object({
  from: z.enum(["home", "work"]),
  words: z.string().min(1).max(agentOperationFailureMaxLength),
});
export type AgentOperationFailure = z.infer<typeof AgentOperationFailureSchema>;

/** A page as it was when the operation ended. No path, query or fragment. */
export const AgentOperationPageSchema = z.object({
  tabId: TabIdSchema,
  title: z.string().max(255),
  site: z.string().max(255),
});
export type AgentOperationPage = z.infer<typeof AgentOperationPageSchema>;

const reasonView = z.string().min(1).max(2_000).optional().catch(undefined);

/**
 * One operation as the person's activity list shows it.
 *
 * `failure` and `tabId` came after the first release of this view: both are optional, and a
 * value this app cannot read (a newer Home's) reads as absent, so the row still shows.
 */
export const AgentOperationViewSchema = z.object({
  id: AgentOperationIdSchema,
  tool: z.string().min(1).max(100),
  target: AgentOperationTargetViewSchema,
  mode: ThreadAccessModeSchema,
  effect: z.enum(["read", "write"]),
  state: AgentOperationStateSchema,
  decision: AgentOperationDecisionViewSchema.nullable(),
  outcome: AgentOperationOutcomeSchema.nullable(),
  /** The known cause of an interruption, whether or not anything was sent. */
  ending: AgentOperationEndingSchema.nullable().optional(),
  requestId: RequestIdSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  handedOffAt: z.iso.datetime({ offset: true }).nullable(),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
  page: AgentOperationPageSchema.optional().catch(undefined),
  agentReason: reasonView,
  canReadCalls: z.boolean().optional().catch(undefined),
  /** For a failed or unknown operation, when the Home kept why. */
  failure: AgentOperationFailureSchema.optional().catch(undefined),
  /** The browser tab it worked in, when the Home recorded it with the outcome. */
  tabId: TabIdSchema.optional().catch(undefined),
});
export type AgentOperationView = z.infer<typeof AgentOperationViewSchema>;

/**
 * How long after its last work ends a connected agent still counts as acting: a call that
 * follows quickly reads as one stretch of work, not a flicker. The same window as a browser's
 * and an app's acting presence, so every surface says the same thing at the same moment.
 */
export const agentActingWindowMs = 15_000;

/** The agent's own words on a single line of activity. */
export function agentReasonLine(reason: string): string {
  const text = outsideName(reason, 2000);
  return text.length > 160 ? outsideName(text, 159) + "…" : text;
}

/** One operation a connected agent is running now, as the Home describes it. */
export const AgentLiveOperationSchema = z.object({
  /** Only on the newest operation still running, for the owner. */
  agentReason: z.string().min(1).max(160).optional().catch(undefined),
  id: AgentOperationIdSchema,
  tool: z.string().min(1).max(100),
  target: AgentOperationTargetViewSchema,
  since: z.iso.datetime({ offset: true }),
});
export type AgentLiveOperation = z.infer<typeof AgentLiveOperationSchema>;

/** Where a connected agent's latest command went: Watch follows it there. */
export const AgentLivePlaceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tab"), tabId: TabIdSchema }),
  z.object({
    kind: z.literal("computer"),
    computerId: DeviceIdSchema,
    target: AgentOperationTargetViewSchema,
  }),
]);
export type AgentLivePlace = z.infer<typeof AgentLivePlaceSchema>;

/**
 * What a connected agent is doing now, for the person who owns the Home only: its whole state,
 * sent when any of it changes and for each agent with open work as a socket attaches. The Home's
 * process is the one authority on it: work runs there, so a restart that forgets it is the truth
 * (nothing from before can still act). The agent's own thinking between calls is never seen;
 * `acting` says only what the Home can prove: an operation runs or ended recently, or a browser
 * connection opened or sent a command within `agentActingWindowMs`.
 *
 * Whether the person stopped it is not here: that is durable, on the connection
 * (`AgentConnection.stoppedAt`).
 */
export const AgentLiveSchema = z.object({
  connectionId: AgentConnectionIdSchema,
  /**
   * Counts every change to this agent's history or asks in this Home process: a reader that sees
   * it move rereads `connections.activity` and its pending Requests.
   */
  activity: z.number().int().nonnegative(),
  /** This Home process: a reader that sees a new one rereads, whatever `activity` says. */
  epoch: z.uuid(),
  acting: z.boolean(),
  /** Running now, oldest first. */
  operations: z.array(AgentLiveOperationSchema).max(64),
  /** Raw browser connections (`browser_connect`) open now. */
  connections: z.number().int().nonnegative(),
  /** When the Home last saw it work: an operation starting or ending, a connection closing. */
  lastActivityAt: z.iso.datetime({ offset: true }).optional(),
  /** Where its latest command went, kept between calls; null once its work has closed. */
  place: AgentLivePlaceSchema.nullable(),
  /** What its latest operation targeted. */
  lastTarget: AgentOperationTargetViewSchema.optional(),
});
export type AgentLive = z.infer<typeof AgentLiveSchema>;

export function agentResumeReason(label: string) {
  return `Resume ${outsideName(label, 120)} to go on.`;
}

export function queuedForAgentLine(label: string) {
  return `Queued · ${agentResumeReason(label)}`;
}

/** A settled task whose queue is stopped, or whose most recent run was interrupted. */
export function taskStopped(task: {
  status: string;
  inputQueuePaused: boolean;
  latestRunStatus?: string | null | undefined;
  queuedForAgent?: string | null | undefined;
}) {
  return (
    !task.queuedForAgent &&
    task.status === "idle" &&
    (task.latestRunStatus === "interrupted" || task.inputQueuePaused)
  );
}

/**
 * One command an agent sent through the door, as the person's activity list shows it beside the
 * operations: the Home's sentence naming the agent, and what became of it. A command that asked
 * is listed as its Request (asked, then approved, declined, or ended otherwise).
 */
export const AgentCommandActivitySchema = z.object({
  /** The ledger row's id, or the Request's for one that asked. */
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  /** "Claude Code, from the task “Tidy up”, renamed a task: “Notes”", in the Home's words. */
  sentence: z.string().min(1).max(600),
  task: z
    .object({
      id: z.string().min(1),
      title: z.string().min(1).max(255),
      stopped: z.boolean().optional().catch(undefined),
      queuedForAgent: z.string().min(1).max(120).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  page: AgentOperationPageSchema.optional().catch(undefined),
  agentReason: reasonView,
  browserName: z.string().min(1).max(255).optional().catch(undefined),
  status: z.enum([
    "running",
    "done",
    "failed",
    "unknown",
    "asked",
    "approved",
    "declined",
    "withdrawn",
    "closed",
  ]),
  /** For one the person approved: what the command came to once it ran. */
  outcome: z.enum(["running", "done", "failed", "unknown"]).nullable(),
  requestId: RequestIdSchema.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type AgentCommandActivity = z.infer<typeof AgentCommandActivitySchema>;
