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
    client.watchPersonalResource("browser-profile", invalidate),
    client.subscribeConnectionsChanged(invalidate),
    client.subscribePluginsChanged(invalidate),
  ];
  return () => release.forEach((stop) => stop());
}
const reads = new WeakMap<Pick<HostClient, "getAccess">, ClientRead<AccessView>>();

/** Use the editor's current reading when it is open, and never infer support from a stale one. */
export async function accessAtConsent(client: Pick<HostClient, "getAccess">) {
  const state = reads.get(client)?.getSnapshot();
  return state?.status === "ready" && !state.stale && !state.issue
    ? state.data
    : client.getAccess();
}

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
  this: Pick<HostClient, "rpc">,
  signal?: AbortSignal,
): Promise<AccessView> {
  return unwrapRpcResult(await this.rpc["access.get"]({}, signal ? { signal } : undefined));
}
export async function setAccess(
  this: AccessHost & Pick<HostClient, "dispatch">,
  change: AccessChange,
  expectedRevision?: string,
): Promise<AccessSaveResult> {
  const result = await this.dispatch({
    type: "access.set",
    idempotencyKey: mutationIdempotencyKey("access"),
    change,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  });
  if (result.type !== "access.set") throw new Error("Unexpected access result.");
  const conflict = result.outcome === "conflict";
  await reads.get(this)?.refresh();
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
