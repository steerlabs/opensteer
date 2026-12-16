import { editComputerGrant } from "./access-rule-store.js";
import { revokeComputerConnectionsInTransaction } from "./integration-platform-stores.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import {
  OpensteerError,
  type BrowserProfileId,
  type BrowserSessionId,
  type RunnerId,
} from "@opensteer/core";
import {
  IntegrationConnectionIdSchema,
  IntegrationInstallationIdSchema,
} from "@opensteer/integration-core/ids";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { listEligibleBrowserRunners } from "./browser-home-store.js";
import { assertPersonalOwner } from "./private-resource-owner.js";
import type {
  PrivateResourceActor,
  PrivateResourceStorePort,
  PrivateIntegrationGrant,
} from "./private-resources-port.js";
import { writeIntegrationGrantInTransaction } from "./integration-grant-write.js";

export interface PrivatePasswordsGrants {
  get(
    actor: PrivateResourceActor,
    site: string,
  ): Promise<{ readonly loginId: string; readonly revision: number } | null>;
  revoke(actor: PrivateResourceActor, site: string): Promise<void>;
}

export class PrivateResourceStore implements PrivateResourceStorePort {
  private readonly database: Kysely<DatabaseSchema>;
  private readonly passwords: PrivatePasswordsGrants;
  constructor(database: Kysely<DatabaseSchema>, passwords: PrivatePasswordsGrants) {
    this.database = database;
    this.passwords = passwords;
  }

  async assertOwner(actor: PrivateResourceActor): Promise<void> {
    await this.#assertOwner(this.database, actor);
  }

  async #assertOwner(database: Kysely<DatabaseSchema>, actor: PrivateResourceActor): Promise<void> {
    const owner = await assertPersonalOwner(database, actor.ownerId);
    if (owner.deploymentId !== actor.deploymentId) throw unavailable();
    if (actor.threadId) {
      const task = await database
        .selectFrom("threads")
        .select("id")
        .where("id", "=", actor.threadId)
        .where("createdBy", "=", actor.ownerId)
        .executeTakeFirst();
      if (!task) throw unavailable();
    }
    if (actor.runId) {
      const run = await database
        .selectFrom("runs")
        .select("threadId")
        .where("id", "=", actor.runId)
        .where("requestedBy", "=", actor.ownerId)
        .executeTakeFirst();
      if (!run || !actor.threadId || run.threadId !== actor.threadId) throw unavailable();
    }
  }
  async integrationGrants(actor: PrivateResourceActor) {
    await this.assertOwner(actor);
    const rows = await this.database
      .selectFrom("integrationGrants")
      .select(["connectionId", "installationId", "isDefault", "access", "alias"])
      .where("ownerUserId", "=", actor.ownerId)
      .where("status", "=", "active")
      .where("revokedAt", "is", null)
      .execute();
    return rows;
  }
  async setIntegrationGrant(
    actor: PrivateResourceActor,
    grant: PrivateIntegrationGrant,
  ): Promise<void> {
    await this.assertOwner(actor);
    const connectionId =
      grant.connectionId === null ? null : IntegrationConnectionIdSchema.parse(grant.connectionId);
    await withPersonalTransaction(this.database, async (tx) => {
      await this.#assertOwner(tx, actor);
      await (connectionId ? editComputerGrant : writeIntegrationGrantInTransaction)(tx, {
        access: grant.access,
        alias: grant.alias ?? "Default",
        connectionId,
        createdBy: actor.ownerId,
        ownerUserId: actor.ownerId,
        installationId: IntegrationInstallationIdSchema.parse(grant.installationId),
        isDefault: grant.isDefault,
      });
    });
  }
  async revokeIntegrationGrant(
    actor: PrivateResourceActor,
    grant: Pick<PrivateIntegrationGrant, "installationId" | "connectionId">,
  ): Promise<void> {
    await this.assertOwner(actor);
    await withPersonalTransaction(this.database, async (tx) => {
      if (grant.connectionId) {
        await this.#assertOwner(tx, actor);
        const id = IntegrationConnectionIdSchema.parse(grant.connectionId);
        const exists = await tx
          .selectFrom("integrationGrants")
          .select("id")
          .where("ownerUserId", "=", actor.ownerId)
          .where("connectionId", "=", id)
          .where("installationId", "=", IntegrationInstallationIdSchema.parse(grant.installationId))
          .where("status", "=", "active")
          .executeTakeFirst();
        if (exists)
          await revokeComputerConnectionsInTransaction(tx, {
            connectionId: id,
            ownerUserId: actor.ownerId,
          });
        return;
      }
      await tx
        .updateTable("integrationGrants")
        .set({ status: "revoked", revokedAt: new Date(), updatedAt: new Date() })
        .where("ownerUserId", "=", actor.ownerId)
        .where("installationId", "=", IntegrationInstallationIdSchema.parse(grant.installationId))
        .where(
          "connectionId",
          grant.connectionId === null ? "is" : "=",
          grant.connectionId === null
            ? null
            : IntegrationConnectionIdSchema.parse(grant.connectionId),
        )
        .execute();
    });
  }
  async browserProfiles(actor: PrivateResourceActor) {
    await this.assertOwner(actor);
    const rows = await this.database
      .selectFrom("browserProfiles")
      .select(["id", "homeRunnerId", "storageBindingVersion", "archivedAt"])
      .where("ownerId", "=", actor.ownerId)
      .execute();
    return rows.flatMap((row) =>
      row.homeRunnerId
        ? [
            {
              id: row.id,
              homeComputerId: row.homeRunnerId,
              storageBindingVersion: row.storageBindingVersion,
              archived: row.archivedAt !== null,
            },
          ]
        : [],
    );
  }
  async assertBrowserProfile(
    actor: PrivateResourceActor,
    profileId: BrowserProfileId,
    computerId: RunnerId,
  ) {
    await this.assertOwner(actor);
    const eligible = await listEligibleBrowserRunners(this.database, actor.ownerId);
    if (!eligible.some((runner) => runner.id === computerId)) throw unavailable();
    const row = await this.database
      .selectFrom("browserProfiles")
      .innerJoin("runners", "runners.id", "browserProfiles.homeRunnerId")
      .select([
        "browserProfiles.id",
        "browserProfiles.homeRunnerId",
        "browserProfiles.storageBindingVersion",
        "browserProfiles.archivedAt",
        "browserProfiles.storageState",
        "browserProfiles.storageRunnerId",
      ])
      .where("browserProfiles.id", "=", profileId)
      .where("browserProfiles.ownerId", "=", actor.ownerId)
      .where("browserProfiles.homeRunnerId", "=", computerId)
      .where("runners.revokedAt", "is", null)
      .executeTakeFirst();
    if (
      !row ||
      row.archivedAt ||
      (row.storageState === "local" && row.storageRunnerId !== computerId)
    )
      throw unavailable();
    return {
      id: row.id,
      homeComputerId: computerId,
      storageBindingVersion: row.storageBindingVersion,
      archived: false,
    };
  }
  async attachBrowserSession(
    actor: PrivateResourceActor,
    sessionId: BrowserSessionId,
  ): Promise<void> {
    await this.assertOwner(actor);
    if (!actor.threadId) throw unavailable();
    const { attachBrowserSession } = await import("./browser-session-store.js");
    const attached = await attachBrowserSession(this.database, {
      sessionId,
      ownerId: actor.ownerId,
      agentBindingId: actor.runId ? `run:${actor.runId}` : `thread:${actor.threadId}`,
    });
    if (!attached) throw unavailable();
  }
  async detachBrowserSession(
    actor: PrivateResourceActor,
    sessionId: BrowserSessionId,
  ): Promise<void> {
    await this.assertOwner(actor);
    if (!actor.threadId) throw unavailable();
    await this.database
      .deleteFrom("browserSessionAttachments")
      .where("sessionId", "=", sessionId)
      .where("ownerId", "=", actor.ownerId)
      .where("agentBindingId", "=", actor.runId ? `run:${actor.runId}` : `thread:${actor.threadId}`)
      .execute();
  }
  async passwordsGrant(actor: PrivateResourceActor, site: string) {
    await this.assertOwner(actor);
    return this.passwords.get(actor, site);
  }
  async revokePasswordsGrant(actor: PrivateResourceActor, site: string): Promise<void> {
    await this.assertOwner(actor);
    await this.passwords.revoke(actor, site);
  }
}
function unavailable() {
  return new OpensteerError({ code: "not_found", message: "Private resource is unavailable" });
}
