import type { DatabaseSchema } from "@opensteer/database";
import { readPhoneLayout } from "@opensteer/protocol";
import type { Selectable } from "kysely";

/** What this Home's release says about interface builds. */
export interface UiRelease {
  readonly hostApiVersion: number;
  readonly minimumHostApiVersion: number;
  readonly interfaceEpoch: number;
  /** The commit the Home was built from; null when unknown. */
  readonly sourceRevision: string | null;
}

type BuildRow = Selectable<DatabaseSchema["uiBuilds"]>;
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
