import { RunIdSchema, type ThreadId, type UserId } from "@opensteer/core";
import type { AuthoritySubject, DatabaseSchema } from "@opensteer/database";
import type { UiBuild, UiPlatform } from "@opensteer/protocol";
import type { Kysely, Selectable } from "kysely";
import type { MobileUiPlatform } from "./expo-updates.js";

/** The platform cause the update task's first message carries: the Home started it. */
export const uiUpdateCause = "interface-update";

/**
 * The versions a build is judged by: this Home's `hostApiVersion`, and the two minimums a build
 * must meet to be served (`minimumHostApiVersion`, `minimumUiBuildApiVersion`).
 */
export interface UiVersions {
  readonly current: number;
  readonly minimumHost: number;
  readonly minimumUi: number;
}

/** The lowest `hostApiVersion` a served build may have. */
export const servedFrom = (versions: UiVersions) =>
  Math.max(versions.minimumHost, versions.minimumUi);

/**
 * What a rebuild fixes, as one key per platform: the Home stopped serving the active build because
 * a minimum rose past it, or a phone reported a runtime it was not made for. Either minimum rising
 * is the same cause, named by the minimum the build must now meet.
 */
export type UiUpdateCause =
  | { readonly kind: "minimum"; readonly minimum: number }
  | {
      readonly kind: "runtime";
      readonly platform: MobileUiPlatform;
      readonly runtimeVersion: string;
    };

export function causeKey(cause: UiUpdateCause): string {
  return cause.kind === "minimum"
    ? `minimum:${cause.minimum}`
    : `runtime:${cause.platform}:${cause.runtimeVersion}`;
}

export type UiUpdateRow = Selectable<DatabaseSchema["uiUpdates"]>;

/** What starting an update asks of the Home: an ordinary task of the owner's, with this message. */
export interface UiUpdateTask {
  readonly ownerId: UserId;
  /** Names the task's creation and first message: starting it again finds the same task. */
  readonly updateId: string;
  readonly title: string;
  readonly message: string;
}

/**
 * Starts the update's task: the owner's own task on the Home's computer, in Agent home, with the
 * mode and model their new tasks get. Throws when there is nowhere to run it yet.
 */
export type StartUiUpdateTask = (task: UiUpdateTask) => Promise<ThreadId>;

/** The task a subject works in, when it is a Run: the one whose update it may be doing. */
export async function subjectTask(
  database: Kysely<DatabaseSchema>,
  subject: AuthoritySubject | undefined,
): Promise<ThreadId | null> {
  if (subject?.kind !== "binding" || !subject.bindingId.startsWith("run:")) return null;
  const runId = RunIdSchema.safeParse(subject.bindingId.slice(4));
  if (!runId.success) return null;
  const run = await database
    .selectFrom("runs")
    .select("threadId")
    .where("id", "=", runId.data)
    .executeTakeFirst();
  return run?.threadId ?? null;
}

const platformWords = { web: "web", mobile: "phone" } as const;

export function updateTaskTitle(platform: UiPlatform): string {
  return `Update the ${platformWords[platform]} interface`;
}

/** The first message of an update task: why it started, the facts, and the steps. */
export function updateTaskMessage(input: {
  readonly platform: UiPlatform;
  readonly cause: UiUpdateCause | null;
  readonly build: UiBuild;
  readonly served: boolean;
  readonly sourceRevision: string | null;
  readonly hostApiVersion: number;
}): string {
  const { platform, cause, build } = input;
  const branch = platform === "web" ? "custom" : "custom-mobile";
  const guide = platform === "web" ? "customize.md" : "customize-mobile.md";
  const why =
    cause === null
      ? "an update was asked for"
      : cause.kind === "minimum"
        ? `this Home no longer serves interfaces made before Opensteer API ${cause.minimum}`
        : `a phone now runs Opensteer with ${cause.platform} runtime ${cause.runtimeVersion}, which the build was not made for`;
  const meanwhile = input.served
    ? "The current build stays in use until you publish the new one."
    : "Until you publish the new one, the person has the standard interface.";
  const runtimes = build.runtimeVersions
    ? `, runtime versions ${Object.entries(build.runtimeVersions)
        .map(([name, version]) => `${name} ${version}`)
        .join(", ")}`
    : "";
  // An older second phone reports a runtime the Home had not seen too: the agent judges.
  const target =
    cause?.kind === "runtime"
      ? ` Publish it for the runtime the person's phones run now, usually ${cause.platform} ${cause.runtimeVersion} (opensteer_state area "ui" lists each runtime phones reported, and when).`
      : "";
  return [
    `Opensteer started this task to update the custom ${platformWords[platform]} interface, because ${why}. ${meanwhile}`,
    "",
    `- The build to update: ${build.buildId}, made for Opensteer API ${build.hostApiVersion}${runtimes}.`,
    `- This Home: source revision ${input.sourceRevision ?? 'unknown (read opensteer_state with area "ui")'}, Opensteer API ${input.hostApiVersion}.`,
    "",
    `Follow "Updating" in references/${guide} of opensteer:tasks:`,
    `1. Find the source: by convention the clone at ui/opensteer in Agent home, branch ${branch}. If it is not there, look for it. If you cannot find it, say so here and stop.`,
    "2. Fetch the Home's source revision and rebase the branch onto it. Settle conflicts whose answer is clear. When one needs the person's choice (for example, a screen they customized was redesigned upstream), ask them with ask_person instead of guessing.",
    "3. Install, typecheck and build with the repository's own build.",
    `4. Publish and activate it with ui.publish from this task.${target}`,
    "",
    "If you cannot finish, say what stopped you; the person keeps what they have.",
  ].join("\n");
}
