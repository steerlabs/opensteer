import { join } from "node:path";
import {
  automationsPausedCause,
  automationsPausedText,
  createId,
  taskDonePauseReason,
  type ThreadId,
  type TriggerId,
  type TriggerRevisionId,
  type UserId,
} from "@opensteer/core";
import {
  AutomationScriptSchema,
  nextTriggerFireAfter,
  TriggerScheduleSchema,
  type TriggerSource,
} from "@opensteer/triggers";
import type { HarnessProcessLaunchWrapper } from "@opensteer/harness";
import { HarnessInputSchema, type HarnessInput } from "@opensteer/protocol";
import { isRecord } from "@opensteer/shared/isRecord";
import { installOpensteerCli } from "../../apps/runner/src/agent/opensteer-cli.js";
import { AutomationScriptExecutor } from "../../apps/runner/src/agent/script-executor.js";
import type { EvalCase } from "./cases.js";
import type { RecordedCall } from "./grader.js";

type Automations = NonNullable<EvalCase["automations"]>;
interface Kept {
  readonly automation: Record<string, unknown> & {
    readonly id: TriggerId;
    readonly name: string;
    readonly currentRevisionId: TriggerRevisionId;
    readonly status: string;
  };
  readonly revision: Record<string, unknown> & { readonly source: TriggerSource };
}

/** The task's automations, kept as the Home keeps them: an agent reads back what it made. */
export class AutomationFixture {
  readonly #kept = new Map<string, Kept>();
  readonly #ran: { readonly automationId: TriggerId }[] = [];
  readonly #task: { readonly id: ThreadId; readonly title: string; readonly owner: UserId };

  constructor(
    automations: Automations,
    task: { readonly id: ThreadId; readonly title: string; readonly owner: UserId },
  ) {
    this.#task = task;
    for (const { status, pauseReason, ...input } of automations)
      this.#write(input, { status, pauseReason });
  }

  /** What the Home left the task when Done paused its automations, for the next turn to read. */
  pausedNote(): HarnessInput[] {
    const paused = [...this.#kept.values()].flatMap(({ automation }) =>
      automation.pauseReason === taskDonePauseReason ? [automation] : [],
    );
    if (paused.length === 0) return [];
    return [
      HarnessInputSchema.parse({
        author: { kind: "platform", cause: automationsPausedCause },
        content: [{ type: "text", text: automationsPausedText(paused) }],
        createdAt: new Date().toISOString(),
        kind: "continuation",
        messageId: createId("message"),
      }),
    ];
  }

  /**
   * Runs each reminder the agent left active as the Runner does when it is due, with its executor
   * and `opensteer` command, against this case's Home. What it calls is recorded as `script:<tool>`.
   */
  async fireReminders(input: {
    readonly checkout: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly host: { readonly calls: RecordedCall[]; readonly secret: string; readonly url: URL };
    readonly privateDirectory: string;
    readonly signal: AbortSignal;
    readonly workingDirectory: string;
    /** The sample's own sandbox: an agent wrote what runs here. */
    readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
  }): Promise<void> {
    const { calls, secret, url } = input.host;
    const { TMPPREFIX } = input.environment;
    const executor = new AutomationScriptExecutor({
      baseEnvironment: input.environment,
      cli: installOpensteerCli(join(input.privateDirectory, "opensteer-cli")),
      nativeFsHelperBinary: join(
        input.checkout,
        "apps/runner/native-fs-helper/opensteer-native-fs",
      ),
      nodeExecutable: process.execPath,
      privateDirectory: join(input.privateDirectory, "scripts"),
    });
    for (const { automation, revision } of this.#kept.values()) {
      const { source } = revision;
      if (automation.status !== "active" || source.kind !== "schedule") continue;
      if (source.schedule.kind !== "at") continue;
      const before = calls.length;
      const firingId = createId("triggerOccurrence");
      const { status, stderr } = await executor.execute({
        automationId: automation.id,
        endpoints: { mcp: { token: secret, url: new URL("/agent", url).href } },
        event: {
          automationId: automation.id,
          firedAt: source.schedule.at,
          firingId,
          kind: "schedule",
          scheduledFor: source.schedule.at,
          taskId: this.#task.id,
        },
        firingId,
        planLaunch: async () => (launch) =>
          input.wrapProcessLaunch({
            ...launch,
            // Where the sandbox lets zsh write a here-document; a script's environment leaves it out.
            environment: { ...(TMPPREFIX && { TMPPREFIX }), ...launch.environment },
          }),
        script: AutomationScriptSchema.parse(revision.script),
        signal: input.signal,
        workspace: { instructions: undefined, path: input.workingDirectory },
      });
      const made = calls.splice(before).map((call) => ({ ...call, tool: `script:${call.tool}` }));
      const ended = { automation: automation.name, status, stderr };
      calls.push(...made, { at: Date.now(), tool: "script:ended", args: ended, valid: true });
    }
  }

  call(name: string, args: Record<string, unknown>): unknown {
    if (name === "opensteer_automation_list")
      return {
        automations: [...this.#kept.values()].map(({ automation, revision }) => ({
          ...automation,
          source: revision.source,
          taskTitle: this.#task.title,
          latestOccurrence: null,
          watch: null,
        })),
      };
    if (name === "opensteer_automation_create") return this.#write(args, {});
    const held = this.#kept.get(String(args.automationId));
    if (!held) return { $error: "Automation not found", $code: "not_found" };
    const { id, currentRevisionId: revisionId } = held.automation;
    if (name === "opensteer_automation_read")
      return {
        ...held,
        occurrences: this.#ran.filter(({ automationId }) => automationId === id),
        secretNames: [],
      };
    if (name === "opensteer_automation_update") {
      if (args.expectedRevisionId !== held.automation.currentRevisionId)
        return { $error: "The automation changed. Read it again.", $code: "conflict" };
      return this.#write(args, { held });
    }
    if (args.action === "run_now") {
      const at = new Date().toISOString();
      const occurrence = {
        id: createId("triggerOccurrence"),
        automationId: id,
        revisionId,
        commandId: createId("command"),
        event: {
          id: createId("triggerOccurrence"),
          payload: args.payload ?? null,
          receivedAt: at,
          source: { kind: "manual" },
          automation: { id, revisionId, taskId: this.#task.id },
        },
        status: "succeeded",
        createdAt: at,
        startedAt: at,
        completedAt: at,
        exitCode: 0,
        error: null,
        result: null,
        stdout: "",
        stderr: "",
      };
      this.#ran.push(occurrence);
      return { ...held, occurrence };
    }
    const status = { pause: "paused", resume: "active", archive: "archived" }[String(args.action)];
    return this.#write({}, { held, status, nextFireAt: args.nextFireAt });
  }

  #write(
    args: Record<string, unknown>,
    change: {
      readonly held?: Kept;
      readonly status?: string | undefined;
      readonly pauseReason?: string | null | undefined;
      readonly nextFireAt?: unknown;
    },
  ): Kept {
    const { held } = change;
    const now = new Date();
    const status = change.status ?? held?.automation.status ?? "active";
    const source = isRecord(args.source) ? sourceOf(args.source) : held!.revision.source;
    const next =
      status === "active" && source.kind === "schedule"
        ? nextTriggerFireAfter(source.schedule, now)
        : null;
    const id = held?.automation.id ?? createId("trigger");
    const revisionId =
      held && !args.script && !args.source
        ? held.automation.currentRevisionId
        : createId("triggerRevision");
    const made = {
      createdAt: now.toISOString(),
      createdBy: this.#task.owner,
      createdByTaskId: this.#task.id,
    };
    const kept: Kept = {
      automation: {
        ...made,
        consecutiveFailures: 0,
        ...held?.automation,
        name: String(args.name ?? held?.automation.name),
        id,
        taskId: this.#task.id,
        kind: source.kind,
        status,
        pauseReason: status === "active" ? null : (change.pauseReason ?? null),
        nextFireAt: change.nextFireAt ?? next?.toISOString() ?? null,
        currentRevisionId: revisionId,
        updatedAt: now.toISOString(),
      },
      revision: {
        ...made,
        ordinal: 1,
        ...held?.revision,
        ...(args.script ? { script: AutomationScriptSchema.parse(args.script) } : {}),
        id: revisionId,
        automationId: id,
        source,
      },
    };
    this.#kept.set(id, kept);
    return kept;
  }
}

function sourceOf({ kind, ...schedule }: Record<string, unknown>): TriggerSource {
  if (kind !== "schedule") return { kind: kind === "watch" ? "watch" : "webhook" };
  return {
    kind,
    schedule: TriggerScheduleSchema.parse(
      schedule.at
        ? { kind: "at", at: schedule.at }
        : { kind: "cron", expression: schedule.cron, timezone: schedule.timezone },
    ),
  };
}
