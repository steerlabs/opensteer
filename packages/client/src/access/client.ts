import {
  accessChangeTarget,
  type AccessChange,
  type AccessSetResult,
  type AccessView,
} from "@opensteer/protocol";
import type { HostClient } from "../host/client.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "../host/rpc-result.js";
import { createClientRead, type ClientRead } from "../reads/client-read.js";
import { accessCopy } from "./copy.js";
import { accessRevision } from "./destinations.js";

type AccessHost = Pick<
  HostClient,
  | "connection"
  | "watchPersonalResource"
  | "subscribeConnectionsChanged"
  | "subscribePluginsChanged"
  | "getAccess"
>;
/** Hears everything that can change what agents may use, or what there is to choose from. */
export function watchAccess(client: AccessHost, invalidate: () => void) {
  const release = [
    client.watchPersonalResource("machine", invalidate),
    client.subscribeConnectionsChanged(invalidate),
    client.subscribePluginsChanged(invalidate),
  ];
  return () => release.forEach((stop) => stop());
}
const reads = new WeakMap<AccessHost, ClientRead<AccessView>>();
export function accessRead(client: AccessHost) {
  const existing = reads.get(client);
  if (existing) return existing;
  const read = createClientRead(client, {
    key: "access",
    label: accessCopy.read,
    read: (signal) => client.getAccess(signal),
    subscribeInvalidation: (invalidate) => watchAccess(client, invalidate),
  });
  reads.set(client, read);
  return read;
}

export type AccessSaveResult = AccessSetResult & { message: string | null };
export async function getAccess(
  this: Pick<HostClient, "accessRulesAvailable" | "rpc">,
  signal?: AbortSignal,
): Promise<AccessView> {
  if (!this.accessRulesAvailable()) throw new Error(accessCopy.update);
  return unwrapRpcResult(await this.rpc["access.get"]({}, signal ? { signal } : undefined));
}
export async function setAccess(
  this: AccessHost & Pick<HostClient, "accessRulesAvailable" | "dispatch">,
  change: AccessChange,
  expectedRevision?: string,
): Promise<AccessSaveResult> {
  if (!this.accessRulesAvailable()) throw new Error(accessCopy.update);
  const result = await this.dispatch({
    type: "access.set",
    idempotencyKey: mutationIdempotencyKey("access"),
    change,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  });
  if (result.type !== "access.set") throw new Error("Unexpected access result.");
  const conflict = result.outcome === "conflict";
  const read = reads.get(this);
  if (read) await read.refresh();
  else if (conflict) await this.getAccess();
  return { ...result, message: conflict ? accessCopy.conflict : null };
}

/** Always save against what the person saw, even if a newer read has arrived. */
export async function saveAccess(
  client: Pick<HostClient, "setAccess">,
  view: AccessView,
  change: AccessChange,
) {
  const revision = accessRevision(view, accessChangeTarget(change));
  if (!revision) throw new Error(accessCopy.conflict);
  return client.setAccess(change, revision);
}
