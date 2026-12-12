import { RunIdSchema, type ThreadId, type UserId } from "@opensteer/core";
import type { AuthoritySubject, DatabaseSchema } from "@opensteer/database";
import { readPhoneLayout, defaultUiUpdateRequest, uiUpdateDetails } from "@opensteer/protocol";
import { sql, type Kysely, type Selectable } from "kysely";

export { uiUpdateCause } from "@opensteer/protocol";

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
 * Served. A web build: made from source of this Home's interface epoch, for a Host API the Home
 * answers (from its minimum to its own: a build from a later Opensteer than the Home is not). A
 * phone layout: a version this Home reads, whatever Opensteer took it.
 */
export const served = (
  build: Pick<BuildRow, "platform" | "epoch" | "hostApiVersion" | "layout">,
  release: UiRelease,
) =>
  build.platform === "mobile"
    ? build.layout !== null && "layout" in readPhoneLayout(build.layout)
    : build.epoch === release.interfaceEpoch &&
      build.hostApiVersion >= release.minimumHostApiVersion &&
      build.hostApiVersion <= release.hostApiVersion;

/**
 * A web build made from another source revision than the Home's, or either is unknown: an update
 * rebuilds it.
 */
export const behind = (build: Pick<BuildRow, "sourceRevision">, release: UiRelease) =>
  build.sourceRevision === null ||
  release.sourceRevision === null ||
  build.sourceRevision !== release.sourceRevision;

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
 * The update a Run works on: its task's, or that of a task its task descends from (a task the
 * update task delegated to). Undefined for anyone but a Run.
 */
export async function lineageUpdate(
  database: Kysely<DatabaseSchema>,
  subject: AuthoritySubject | undefined,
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
    .orderBy("createdAt", "desc")
    .executeTakeFirst();
}

export const updateTaskTitle = "Update the web interface";

/** The host supplies context and boundaries. The agent chooses how to adapt the source. */
export function updateTaskMessage(input: {
  readonly request: string | null;
  readonly build: Pick<BuildRow, "buildId" | "platform" | "layout" | "review"> & BuildFacts;
  readonly release: UiRelease;
}): string {
  const { build, release, request } = input;
  return [
    request ?? defaultUiUpdateRequest,
    "",
    uiUpdateDetails,
    "The owner started this task to prepare an interface preview. Follow opensteer:interface, references/web.md.",
    `The saved web build is ${build.buildId}, based on ${build.sourceRevision ?? "unknown"} (API ${build.hostApiVersion}). Its custom commit is ${build.review?.customRevision ?? "unknown, verify the source before changing anything"}.`,
    `This Home runs ${release.sourceRevision ?? 'an unknown revision (read opensteer_state with area "ui")'} (API ${release.hostApiVersion}). ${served(build, release) ? "The custom interface is still active." : "Standard is active."}`,
    "Find the source in Agent home (usually ui/opensteer). Work in a separate copy. Preserve the original and any uncommitted work. Resolve straightforward conflicts yourself. If a visible design decision is unclear, ask with ask_person in this task.",
    "Check the result and commit the proposed source. Include a sample-data screenshot named opensteer-preview.png in the build folder. Stage with ui.publish and activate: false. Never activate the build. Report the preview for owner review, or explain what blocked it.",
  ].join("\n");
}
