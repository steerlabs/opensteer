import { RunIdSchema, type ThreadId, type UserId } from "@opensteer/core";
import type { AuthoritySubject, DatabaseSchema, UiUpdateCause } from "@opensteer/database";
import type { UiPhoneRuntimeVersions, UiPlatform } from "@opensteer/protocol";
import { sql, type Kysely, type Selectable } from "kysely";

/** The platform cause the update task's first message carries: the Home started it. */
export const uiUpdateCause = "interface-update";

/** What this Home's release says about interface builds. */
export interface UiRelease {
  readonly hostApiVersion: number;
  readonly minimumHostApiVersion: number;
  readonly interfaceEpoch: number;
  /** The commit the Home was built from; null when unknown. */
  readonly sourceRevision: string | null;
}

type BuildRow = Selectable<DatabaseSchema["uiBuilds"]>;
type BuildFacts = Pick<BuildRow, "epoch" | "hostApiVersion" | "sourceRevision">;
export type UiUpdateRow = Selectable<DatabaseSchema["uiUpdates"]>;

/**
 * Served: made from source of this Home's interface epoch, for a Host API the Home answers (from
 * its minimum to its own: a build from a later Opensteer than the Home is not).
 */
export const served = (build: Pick<BuildRow, "epoch" | "hostApiVersion">, release: UiRelease) =>
  build.epoch === release.interfaceEpoch &&
  build.hostApiVersion >= release.minimumHostApiVersion &&
  build.hostApiVersion <= release.hostApiVersion;

/** Made from another source revision than the Home's, or either is unknown: an update rebuilds it. */
export const behind = (build: Pick<BuildRow, "sourceRevision">, release: UiRelease) =>
  build.sourceRevision === null ||
  release.sourceRevision === null ||
  build.sourceRevision !== release.sourceRevision;

/**
 * Why the active build needs an update now, read from state alone, or null: the Home no longer
 * serves it (another interface epoch, or a Host API minimum past it), or, on the phone, the
 * runtime phones of an OS it was made for reported most recently is another one.
 */
export function updateCause(
  active: Pick<BuildRow, "platform" | "runtimeVersions"> & BuildFacts,
  release: UiRelease,
  phones: UiPhoneRuntimeVersions,
): UiUpdateCause | null {
  if (active.epoch !== release.interfaceEpoch)
    return { kind: "epoch", epoch: release.interfaceEpoch };
  if (active.hostApiVersion < release.minimumHostApiVersion)
    return { kind: "minimum", minimumHostApiVersion: release.minimumHostApiVersion };
  if (active.platform !== "mobile") return null;
  for (const platform of ["ios", "android"] as const) {
    const made = active.runtimeVersions?.[platform];
    const latest = phones[platform]?.[0]?.runtimeVersion;
    if (made !== undefined && latest !== undefined && latest !== made)
      return { kind: "runtime", platform, runtimeVersion: latest };
  }
  return null;
}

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

/**
 * The update a Run works on, for a platform: its task's, or that of a task its task descends
 * from (a task the update task delegated to). Undefined for anyone but a Run.
 */
export async function lineageUpdate(
  database: Kysely<DatabaseSchema>,
  subject: AuthoritySubject | undefined,
  platform: UiPlatform,
): Promise<UiUpdateRow | undefined> {
  if (subject?.kind !== "binding" || !subject.bindingId.startsWith("run:")) return undefined;
  const runId = RunIdSchema.safeParse(subject.bindingId.slice(4));
  if (!runId.success) return undefined;
  const { rows } = await sql<{ id: ThreadId }>`
    with recursive lineage(id, parent_thread_id) as (
      select thread.id, thread.parent_thread_id from runs
      join threads thread on thread.id = runs.thread_id where runs.id = ${runId.data}
      union
      select thread.id, thread.parent_thread_id from threads thread
      join lineage on thread.id = lineage.parent_thread_id
    ) select id from lineage
  `.execute(database);
  if (!rows.length) return undefined;
  return database
    .selectFrom("uiUpdates")
    .selectAll()
    .where(
      "threadId",
      "in",
      rows.map(({ id }) => id),
    )
    .where("platform", "=", platform)
    .orderBy("createdAt", "desc")
    .executeTakeFirst();
}

const platformWords = { web: "web", mobile: "phone" } as const;

export function updateTaskTitle(platform: UiPlatform): string {
  return `Update the ${platformWords[platform]} interface`;
}

/** The first message of an update task: why it started, the facts, and the steps. */
export function updateTaskMessage(input: {
  readonly platform: UiPlatform;
  readonly cause: UiUpdateCause | null;
  readonly build: Pick<BuildRow, "buildId" | "runtimeVersions"> & BuildFacts;
  readonly release: UiRelease;
}): string {
  const { platform, cause, build, release } = input;
  const branch = platform === "web" ? "custom" : "custom-mobile";
  const guide = platform === "web" ? "customize.md" : "customize-mobile.md";
  const why =
    cause === null
      ? "an update was asked for"
      : cause.kind === "epoch"
        ? "this Opensteer changed the interface enough that it no longer serves interfaces made before it"
        : cause.kind === "minimum"
          ? `this Home no longer serves interfaces made for Opensteer API before ${cause.minimumHostApiVersion}`
          : `phones now run Opensteer with ${cause.platform} runtime ${cause.runtimeVersion}, which the build was not made for`;
  const meanwhile = served(build, release)
    ? "The current build stays in use until you publish the new one."
    : "Until you publish the new one, the person has the standard interface.";
  const runtimes = build.runtimeVersions
    ? `, runtime versions ${Object.entries(build.runtimeVersions)
        .map(([name, version]) => `${name} ${version}`)
        .join(", ")}`
    : "";
  // An older second phone that reported last names its runtime too: the agent judges.
  const target =
    cause?.kind === "runtime"
      ? ` Publish it for the runtime the person's phones run now, usually ${cause.platform} ${cause.runtimeVersion} (opensteer_state area "ui" lists each runtime phones reported, and when).`
      : "";
  return [
    `Opensteer started this task to update the custom ${platformWords[platform]} interface, because ${why}. ${meanwhile}`,
    "",
    `- The build to update: ${build.buildId}, made from source revision ${build.sourceRevision ?? "unknown"} (Opensteer API ${build.hostApiVersion}${runtimes}).`,
    `- This Home: source revision ${release.sourceRevision ?? 'unknown (read opensteer_state with area "ui")'}, Opensteer API ${release.hostApiVersion}.`,
    "",
    `Follow "Updating" in references/${guide} of opensteer:tasks:`,
    `1. Find the source: by convention the clone at ui/opensteer in Agent home, branch ${branch}; if it is not there, look for it in Agent home.`,
    "2. Fetch the Home's source revision, point refs/opensteer/upstream at it, and rebase the branch onto it. Settle the conflicts whose answer is clear.",
    "3. Install, typecheck and build with the repository's own build.",
    `4. Publish and activate it with ui.publish, from this task or a task you delegate to.${target}`,
    "",
    "When you cannot finish (you cannot find the source, or the build does not pass) or a choice is the person's (a conflict in a screen they customized), ask them with ask_person: it reaches them in Needs you. Until you publish, they keep what they have. Once it is published, a short reply is enough.",
  ].join("\n");
}
