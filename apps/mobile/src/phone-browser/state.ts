import type {
  BrowserAttachTicketClaims,
  BrowserDialog,
  BrowserRuntimeServerMessage,
} from "@opensteer/protocol/browser";
import type {
  BrowserCapabilityReference,
  BrowserChannelId,
} from "@opensteer/protocol/browser-relay";
import type { NativeTabMetadata, PhoneLifecycleState } from "./native-port.js";

export type PhoneTabState = "live-visible" | "live-covered" | "retained" | "discarded" | "closed";
export interface PhoneTab {
  readonly id: string;
  readonly sessionId: string;
  readonly order: number;
  readonly openerId: string | null;
  metadata: NativeTabMetadata;
  lastDocumentId: string;
  state: PhoneTabState;
  dialog: BrowserDialog | null;
  lastUsed: number;
  presentationGeneration: number;
  editingContextId: string | null;
}
export interface PhoneSession {
  claims: BrowserAttachTicketClaims;
  readonly initialId: string;
  readonly storeHandle: string | null;
  allocationPermit: string;
  readonly tabs: Map<string, PhoneTab>;
  readonly channels: Set<BrowserChannelId>;
  readonly opened: Map<string, { fingerprint: string; outcome: Promise<string> }>;
  readonly closed: Set<string>;
  activeId: string | null;
  revision: number;
  closing: boolean;
}
export interface PhoneChannel {
  readonly id: BrowserChannelId;
  capability: BrowserCapabilityReference;
  readonly session: PhoneSession;
  readonly epoch: number;
  readonly claims: BrowserAttachTicketClaims;
  /** The tabs this channel's viewer follows; pictures of them travel only over the media link. */
  readonly subscriptions: Set<string>;
  /** The Host's media streams started on this channel; their producers end with it. */
  readonly media: Set<number>;
  /** What native reported before this channel's snapshot went out; null once it has. */
  held: BrowserRuntimeServerMessage[] | null;
}
export function isLive(tab: PhoneTab): boolean {
  return tab.state === "live-visible" || tab.state === "live-covered";
}

let nativeLifecycle: PhoneLifecycleState | null = null;
const lifecycleListeners = new Set<() => void>();

export function publishNativeLifecycle(state: PhoneLifecycleState): void {
  if (nativeLifecycle && state.seq <= nativeLifecycle.seq) return;
  nativeLifecycle = state;
  for (const listener of lifecycleListeners) listener();
}

export function resetNativeLifecycle(): void {
  if (!nativeLifecycle) return;
  nativeLifecycle = null;
  for (const listener of lifecycleListeners) listener();
}

export function subscribeNativeLifecycle(listener: () => void): () => void {
  lifecycleListeners.add(listener);
  return () => {
    lifecycleListeners.delete(listener);
  };
}

export function getNativeLifecyclePhase() {
  return nativeLifecycle?.phase ?? null;
}
