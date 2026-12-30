import { createHmac } from "node:crypto";
import { includedAiModel, includedAiName, type DeploymentId } from "@opensteer/core";
import type { Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { agreedToIncludedAi } from "./before-you-start.js";
import { isGiven } from "./given.js";

export interface IncludedSettings {
  readonly from: Date;
  readonly until: Date;
  readonly origin: string;
  readonly ca: string;
  readonly signingSecret: string;
}

export function includedWindow(preview: { from: string; freeUntil: string }) {
  const from = new Date(preview.from + "T18:00:00.000Z");
  const until = new Date(preview.freeUntil + "T18:00:00.000Z");
  if (from.getUTCDay() !== 4 || +until - +from !== 70 * 86_400_000)
    throw new Error("Match the included AI relay's ten weeks from Thursday at 18:00 UTC.");
  return { from, until };
}

export function includedEnd(until: Date, own?: Date | null) {
  return own && own < until ? own : until;
}

export function issueGrant(secret: string, id: string, now: number, end: number): string {
  const payload = ["ia1", id, now, Math.min(now + 600, end)].join(".");
  return (
    payload +
    "." +
    createHmac("sha256", Buffer.from(secret, "hex")).update(payload).digest("base64url")
  );
}

export async function includedFor(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  deployment: DeploymentId,
  owner: ControlPlaneDatabaseSchema["deployments"]["ownerAccountId"],
  previewFrom: Date,
  settings: IncludedSettings | undefined,
  now: Date,
  workReady: boolean,
): Promise<string | undefined> {
  const row = await tx
    .selectFrom("cloudComputers")
    .select([
      "id",
      "accountId",
      "createdAt",
      "state",
      "billingStatus",
      "stripeSubscriptionId",
      "operatorSuspension",
      "deletionRequestedAt",
      "tombstonedAt",
    ])
    .where("deploymentId", "=", deployment)
    .where("browserOnly", "=", false)
    .where("personalLinux", "=", true)
    .where("adoptDeploymentId", "is", null)
    .where("leftAt", "is", null)
    .where("createdAt", ">=", previewFrom)
    .orderBy("createdAt", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!row || !isGiven(row.stripeSubscriptionId)) return undefined;
  // The preview day determines who is a guest. Only issuance waits for 18:00 UTC.
  if (!settings) return "key-only";
  const account = row.accountId;
  if (
    !account ||
    account !== owner ||
    row.operatorSuspension !== null ||
    row.deletionRequestedAt ||
    row.tombstonedAt ||
    row.billingStatus !== "active" ||
    row.state === "suspended"
  )
    return "ended";
  const stopped = await tx
    .selectFrom("stoppedPeople")
    .select("id")
    .where("accountId", "=", account)
    .executeTakeFirst();
  if (stopped) return "ended";
  const admission = await tx
    .selectFrom("admissions")
    .select(["agreedTo", "enteredAt", "endsAt"])
    .where("accountId", "=", account)
    .where("what", "=", "computer")
    .executeTakeFirst();
  if (now < settings.from) return "waiting";
  const end = Math.floor(+includedEnd(settings.until, admission?.endsAt) / 1000);
  const at = Math.floor(+now / 1000);
  if (at >= end) return "ended";
  if (
    !workReady ||
    row.state !== "active" ||
    !admission?.enteredAt ||
    !agreedToIncludedAi(admission.agreedTo)
  )
    return "waiting";
  // Never spread settings here. Only the Account and the private relay hold signingSecret.
  return JSON.stringify({
    origin: settings.origin,
    ca: settings.ca,
    model: includedAiModel,
    name: includedAiName,
    token: issueGrant(settings.signingSecret, row.id, at, end),
  });
}
