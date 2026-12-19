import { TabIdSchema, type TabId } from "@opensteer/core";
import type {
  HostedHint,
  HostedOpen,
  HostedOpenResult,
  TabLocalSyncResult,
} from "@opensteer/protocol";
import type { HostClient } from "./client.js";
import { unwrapRpcResult } from "./rpc-result.js";

export type { HostedHint, HostedOpen, HostedOpenResult as HostedOpenAnswer };
export type HostedVisit = HostedHint["visits"][number];
export interface HostedBrowserHome {
  open(input: HostedOpen, signal: AbortSignal): Promise<HostedOpenResult>;
  hint(input: HostedHint, signal: AbortSignal): Promise<TabLocalSyncResult>;
}

export function hostedBrowserHome(client: HostClient): HostedBrowserHome {
  return {
    async open(input, signal) {
      const result = await client.rpc["browser.hosted.open"](input, { signal });
      if (!result.ok && result.error.code === "unauthorized") return { signedOut: true };
      return unwrapRpcResult(result);
    },
    async hint(input, signal) {
      const result = await client.rpc["browser.hosted.hint"](input, { signal });
      if (result.ok) return result.data;
      throw new Error("Couldn’t update the tab list.");
    },
  };
}

const prefix = "hbt:";
export function hostedTabId(browserId: string, id: string): TabId {
  return TabIdSchema.parse(prefix + browserId + ":" + id);
}
export function hostedIdentity(tabId: string | undefined) {
  if (!tabId?.startsWith(prefix)) return null;
  const separator = tabId.indexOf(":", prefix.length);
  if (separator <= prefix.length || separator === tabId.length - 1) return null;
  return { browserId: tabId.slice(prefix.length, separator), id: tabId.slice(separator + 1) };
}
