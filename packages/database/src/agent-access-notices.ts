import {
  createId,
  personalNoticeLifetimeMs,
  type AgentGrant,
  type NotificationId,
  type UserId,
} from "@opensteer/core";
import {
  agentAccessNames,
  agentAccessPlaces,
  agentAccessSentence,
  type AgentConnection,
} from "@opensteer/protocol";
import {
  sql,
  type Expression,
  type ExpressionBuilder,
  type Kysely,
  type SqlBool,
  type Transaction,
} from "kysely";
import { AsyncLocalStorage } from "node:async_hooks";
import { activeSelfDevices } from "./device-inventory-store.js";
import { commitPersonalMutation, type PersonalMutation } from "./personal-mutation.js";
import { connectionGrantsAsHeld } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";

const reply = new AsyncLocalStorage<{ accessNoticeId?: NotificationId }>();

/** Keep the committed id on the answer to this call alone, out of the connection and its receipts. */
export async function withAgentAccessNotice<T>(run: () => Promise<T>) {
  const notice: { accessNoticeId?: NotificationId } = {};
  const result = await reply.run(notice, run);
  return { ...result, ...notice };
}

/** One row per decision. A repeat edit of the same connection has its own notice and push id. */
export async function recordAgentAccess(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  connection: AgentConnection,
  now: Date,
  change?: { before: AgentGrant; after: AgentGrant },
) {
  if (connection.plugin) return;
  const { userId, grant } = connection;
  const held =
    change?.after ?? (await connectionGrantsAsHeld(tx, userId, [grant], [connection.id]))[0]!;
  const places = agentAccessPlaces(held, change?.before);
  if (!places) return;
  const profiles = places.profiles.length
    ? await tx
        .selectFrom("browserProfiles")
        .leftJoin(
          activeSelfDevices(tx)
            .select(["deviceDrivers.runnerId", "devices.id as deviceId"])
            .as("home"),
          "home.runnerId",
          "browserProfiles.homeRunnerId",
        )
        .select(["browserProfiles.name", "browserProfiles.madeForConnectionId", "home.deviceId"])
        .where("browserProfiles.ownerId", "=", userId)
        .where("browserProfiles.id", "in", places.profiles)
        .where("browserProfiles.purpose", "=", "person")
        .where("browserProfiles.archivedAt", "is", null)
        .orderBy("browserProfiles.id")
        .execute()
    : [];
  const devices = places.devices.length
    ? await tx
        .selectFrom("devices")
        .select(["id", "name"])
        .where("id", "in", places.devices)
        .where("removedAt", "is", null)
        .where((eb) => eb.or([eb("ownerUserId", "=", userId), eb("ownerKind", "=", "deployment")]))
        .orderBy("id")
        .execute()
    : [];
  const names = agentAccessNames(grant, profiles, devices, connection.id);
  if (change && !names.length && !places.tasks && grant.scope !== "everything") return;
  const main =
    places.tasks && grant.scope === "selected"
      ? (
          await tx
            .selectFrom("devices")
            .select("name")
            .where("kind", "=", "home")
            .where("removedAt", "is", null)
            .executeTakeFirst()
        )?.name
      : null;
  const id = createId("notification");
  await tx
    .insertInto("agentAccessNotices")
    .values({
      id,
      agentConnectionId: connection.id,
      body: agentAccessSentence(connection, names, main),
      occurredAt: now,
    })
    .execute();
  const notice = reply.getStore();
  if (notice)
    mutation.reaction(() => {
      notice.accessNoticeId = id;
    });
  mutation.bumpResource("machine");
  mutation.react({ type: "agentAccess", ownerUserId: userId, noticeId: id });
}

/** Goes before `recordAgentAccess`, and before a browser is made for the connection: notices are
 * locked before browsers and their computers. */
export async function expireAgentAccessNotices(tx: Transaction<DatabaseSchema>, now: Date) {
  await deleteAgentAccessNotices(tx, (eb) =>
    eb("occurredAt", "<=", new Date(now.getTime() - personalNoticeLifetimeMs)),
  );
}

/** Expiry, Disconnect and restore can each clear several notices at once. */
export async function deleteAgentAccessNotices(
  tx: Transaction<DatabaseSchema>,
  matches: (eb: ExpressionBuilder<DatabaseSchema, "agentAccessNotices">) => Expression<SqlBool>,
) {
  const rows = await tx
    .selectFrom("agentAccessNotices")
    .select("id")
    .where(matches)
    .orderBy("id")
    // FOR UPDATE: Delete the matching notices in this transaction.
    .forUpdate()
    .execute();
  if (!rows.length) return false;
  await tx
    .deleteFrom("agentAccessNotices")
    .where(sql<boolean>`id = any(${rows.map(({ id }) => id)}::text[])`)
    .execute();
  return true;
}

/** Disconnecting or removing a connection from the list is also available to agents.
 * Neither action by an agent dismisses what the person was told. */
export function agentAccessNotices(db: Kysely<DatabaseSchema>, userId: UserId, now: Date) {
  return db
    .selectFrom("agentAccessNotices")
    .innerJoin("agentConnections", "agentConnections.id", "agentAccessNotices.agentConnectionId")
    .where("agentConnections.userId", "=", userId)
    .where("agentAccessNotices.occurredAt", ">", new Date(now.getTime() - personalNoticeLifetimeMs))
    .selectAll("agentAccessNotices");
}

export async function dismissAgentAccessNotice(
  db: Kysely<DatabaseSchema>,
  userId: UserId,
  id: NotificationId,
) {
  await commitPersonalMutation(db, async (tx, mutation) => {
    const result = await tx
      .deleteFrom("agentAccessNotices")
      .using("agentConnections")
      .whereRef("agentConnections.id", "=", "agentAccessNotices.agentConnectionId")
      .where("agentAccessNotices.id", "=", id)
      .where("agentConnections.userId", "=", userId)
      .executeTakeFirst();
    if (result.numDeletedRows) mutation.bumpResource("machine");
  });
}
