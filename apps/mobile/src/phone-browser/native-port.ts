import type {
  BrowserNavigationError,
  BrowserTabHistory,
  BrowserTabResidency,
} from "@opensteer/core";
import type {
  BrowserActionErrorCode,
  BrowserActionEvent,
  BrowserActionRequest,
  BrowserActionResult,
  BrowserAttachTicketClaims,
  BrowserClientMessage,
  BrowserDialog,
  BrowserRuntimeActivity,
  BrowserServerMessage,
  BrowserSurface,
  HeldLocalProfile,
  LocalProfileBinding,
} from "@opensteer/protocol/browser";
import type { EditingContext } from "@opensteer/protocol/editing";
import type {
  BrowserRelayToHostMessage,
  RoutedHostToBrowserRelayMessage,
} from "@opensteer/protocol/browser-relay";
import type { RunnerAuxiliaryFrameFence } from "@opensteer/protocol/runner-auxiliary";
import type { ReplayLedgerState } from "@opensteer/browser-core/attach-ticket-policy";

export type PhoneLifecyclePhase = "active" | "interrupted" | "background";

export interface PhoneLifecycleState {
  readonly phase: PhoneLifecyclePhase;
  readonly seq: number;
}

export interface Epoch {
  readonly epoch: number;
}
export interface NativeTabRef extends Epoch {
  readonly sessionId: string;
  readonly tabId: string;
  readonly generation: number;
}
export interface NativeDocumentRef extends NativeTabRef {
  readonly documentId: string;
  readonly geometryRevision: number;
}
export interface NativeTabMetadata {
  readonly generation: number;
  readonly revision: number;
  readonly documentId: string;
  readonly geometryRevision: number;
  readonly captureRevision: number;
  readonly title: string;
  readonly url: string;
  readonly loading: boolean;
  readonly navigationFailed: boolean;
  readonly pendingUrl?: string | null;
  readonly progress?: number | null;
  readonly navigationError?: BrowserNavigationError | null;
  readonly failedUrl?: string | null;
  readonly residency?: BrowserTabResidency;
  readonly history?: BrowserTabHistory | null;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** What the page paints behind itself, `#rrggbb`; null until a page has said. */
  readonly pageColor?: string | null;
  readonly width: number;
  readonly height: number;
}
/** Which browser this is, known as soon as it can hold the person's own pages. */
export interface NativeIdentity {
  readonly epoch?: number;
  readonly platform: "ios" | "android";
  readonly runtimeId: string;
  readonly storageInstanceId: string;
}
/** What agents and other devices can do in it, proven by a self-test. */
export interface NativeQualification extends NativeIdentity {
  readonly browser: boolean;
  readonly sharedControl: boolean;
  readonly agentActions: boolean;
  readonly cdpBoundary: boolean;
  readonly fileStaging: boolean;
}
export interface VerifiedAttach {
  readonly claims: BrowserAttachTicketClaims;
  readonly claimsDigest: string;
  readonly replayState: ReplayLedgerState;
  readonly maxReplayEntries: number;
}
export type NativeViewerMessage = Extract<
  BrowserServerMessage,
  {
    type:
      | "browser.cursor"
      | "browser.editing"
      | "browser.activity"
      | "browser.contextmenu"
      | "clipboard.result"
      | "clipboard.part"
      | "clipboard.data";
  }
>;

type AttachCommand = Extract<RoutedHostToBrowserRelayMessage, { type: "browser.attach" }>;
/** Native keeps the media uplink ticket, a credential, and opens the uplink itself. */
export type PhoneRelayCommand =
  | Exclude<
      RoutedHostToBrowserRelayMessage,
      AttachCommand | { type: `host.auxiliary.${string}` | "browser.media.uplink" }
    >
  | (Omit<AttachCommand, "attachTicket"> & { readonly attachHandle: string });

export type PhoneBrowserNativeEvent =
  | {
      readonly type: "connection";
      readonly state: "offline";
      readonly epoch?: number;
      readonly reason: string;
      readonly parked?: boolean;
      readonly fence?: RunnerAuxiliaryFrameFence;
    }
  | {
      readonly type: "connection";
      readonly state: "online";
      readonly epoch?: number;
      readonly fence: RunnerAuxiliaryFrameFence;
      readonly leaseDeadline: number;
    }
  | {
      readonly type: "relayCommand";
      readonly message: PhoneRelayCommand;
      /** Native strips Opensteer.openTab's operationAuthority ticket as well. */
      readonly authorityHandle?: string;
    }
  | (NativeTabRef & { readonly type: "closed" })
  | (NativeTabRef & { readonly type: "tabChanged"; readonly metadata: NativeTabMetadata })
  | (NativeTabRef & { readonly type: "documentChanged"; readonly metadata: NativeTabMetadata })
  | (NativeTabRef & {
      readonly type: "navigationCommitted" | "navigationFailed";
      readonly metadata: NativeTabMetadata;
      readonly navigationId: string;
    })
  | (NativeTabRef & {
      readonly type: "popup";
      readonly openerId: string;
      readonly openerTabId?: string;
      readonly isPersonOwned?: boolean;
      readonly metadata: NativeTabMetadata;
      readonly consumerToken?: string;
    })
  | (NativeDocumentRef & { readonly type: "dialog" } & (
        | {
            readonly dialog: BrowserDialog;
            /** The answer a prompt suggests. For this phone's screen alone. */
            readonly defaultText?: string;
          }
        | { readonly dialog: null; readonly dialogId: string }
      ))
  | (NativeDocumentRef & {
      readonly type: "upload";
      readonly chooserId: string;
      readonly accept: readonly string[];
      readonly multiple: boolean;
    })
  | (NativeTabRef & {
      readonly type: "download";
      readonly downloadId: string;
      readonly state: "receiving" | "complete" | "failed";
      readonly name: string;
      readonly received: number;
      readonly total?: number;
    })
  | (NativeTabRef & { readonly type: "geometry"; readonly metadata: NativeTabMetadata })
  | (NativeDocumentRef & {
      readonly type: "activity";
      readonly channelId: string;
      readonly report: BrowserRuntimeActivity;
    })
  | (NativeDocumentRef & {
      readonly type: "editing";
      readonly channelId: string;
      readonly context: EditingContext;
    })
  | (NativeDocumentRef & {
      readonly type: "serverMessage";
      readonly channelId: string;
      readonly message: NativeViewerMessage;
    })
  | (Epoch & {
      readonly type: "agentEvent";
      readonly attachmentId: string;
      readonly event: BrowserActionEvent;
    })
  | (Epoch & {
      readonly type: "cdpEvent";
      readonly pipeHandle: string;
      readonly method: string;
      readonly params: Readonly<Record<string, unknown>>;
    })
  | (Epoch & { readonly type: "memoryPressure"; readonly level: "warning" | "critical" })
  | {
      readonly type: "lifecycle";
      readonly phase: PhoneLifecyclePhase;
      readonly seq: number;
    };

export class PhoneBrowserError extends Error {
  readonly code: BrowserActionErrorCode;
  readonly reason?: string;
  constructor(code: BrowserActionErrorCode, message: string, reason?: string) {
    super(message);
    this.name = "PhoneBrowserError";
    this.code = code;
    if (reason !== undefined) {
      Object.defineProperty(this, "reason", { value: reason, enumerable: false });
    }
  }
}

/**
 * Native owns deadlines, authority revalidation, transport, keys, storage and all pixels: the
 * media uplink, its tickets, and the producers that picture tabs on it (`packages/media`).
 */
export interface PhoneBrowserNativePort {
  /** Starts the browser for the person's own pages, which wait for nothing more. */
  initialize(input: Epoch & { deploymentId: string; runnerId: string }): Promise<NativeIdentity>;
  /** Proves what agents can do here and tells the Home. It may take seconds, or fail. */
  qualify(input: Epoch & { deploymentId: string; runnerId: string }): Promise<NativeQualification>;
  /** Stops remote work and dialogs/agent choosers; a person's picker survives for its original page. */
  fence(reason: string): number;
  currentEpoch?(): number;
  currentLifecycle?(): PhoneLifecycleState | null;
  setForeground(input: Epoch & { active: boolean }): Promise<void>;
  onEvent(listener: (event: PhoneBrowserNativeEvent) => Promise<void>): () => void;
  verifyAttach(input: Epoch & { attachHandle: string }): Promise<VerifiedAttach>;
  /** Atomically compares the native ledger witness, fsyncs the claim, then permits allocation. */
  commitAttach(
    input: Epoch & {
      attachHandle: string;
      claimsDigest: string;
      replayTransition: ReplayLedgerState;
    },
  ): Promise<string>;
  sendRelay(input: Epoch & { message: BrowserRelayToHostMessage }): Promise<void>;
  closeChannel(input: Epoch & { channelId: string; code: number }): Promise<void>;
  ensureProfile(
    input: Epoch & {
      binding: LocalProfileBinding;
      initialized: boolean;
      allocationPermit: string;
    },
  ): Promise<string>;
  listProfiles(input: Epoch & { deploymentId: string }): Promise<readonly HeldLocalProfile[]>;
  eraseProfile(
    input: Epoch & {
      binding: LocalProfileBinding;
      deletionId: string;
    },
  ): Promise<"deleted" | "pending-restart">;
  eraseDeployment(input: Epoch & { deploymentId: string }): Promise<readonly HeldLocalProfile[]>;
  /** Only the signed-in app may use this route. It cannot restore a remote tab or supply a store handle. */
  createLocalTab(
    input: Epoch & {
      deploymentId: string;
      runnerId: string;
      sessionId: string;
      tabId: string;
      binding?: LocalProfileBinding;
      state: "retained";
      viewport: { width: number; height: number };
      url: string;
    },
  ): Promise<NativeTabMetadata>;
  createTab(
    input: Epoch & {
      sessionId: string;
      tabId: string;
      allocationPermit: string;
      storeHandle: string | null;
      state: "live" | "retained";
      restoreFrom?: { readonly sessionId: string; readonly generation: number };
      readonly adoptLive?: boolean;
      viewport: { width: number; height: number };
      url?: string;
      navigationId?: string;
    },
  ): Promise<NativeTabMetadata>;
  destroyTab(input: NativeTabRef): Promise<void>;
  suspendTab(input: NativeTabRef & { state: "retained" | "discarded" }): Promise<void>;
  resumeTab(input: NativeTabRef): Promise<NativeTabMetadata>;
  mountTab(
    input: NativeTabRef & {
      hostId: string;
      presentationGeneration: number;
      interactive: boolean;
    },
  ): Promise<NativeTabMetadata>;
  unmountTab(input: NativeTabRef & { presentationGeneration: number }): Promise<void>;
  resizeTab(
    input: NativeDocumentRef & { width: number; height: number },
  ): Promise<NativeTabMetadata>;
  navigate(
    input: NativeDocumentRef & {
      kind: "go" | "back" | "forward" | "reload" | "stop" | "goToHistory";
      historyIndex?: number;
      readonly channelId?: string;
      url?: string;
      ignoreCache?: boolean;
      navigationId?: string;
    },
  ): Promise<void>;
  respondDialog(
    input: NativeDocumentRef & {
      dialogId: string;
      readonly channelId?: string;
      accept: boolean;
      promptText?: string;
    },
  ): Promise<void>;
  respondUpload(
    input: NativeDocumentRef & {
      chooserId: string;
      stagedFileIds: readonly string[];
    },
  ): Promise<readonly { fileId: string; name: string; size: number }[]>;
  attachAgent(
    input: Epoch & {
      channelId: string;
      sessionId: string;
      attachmentId: string;
      actorToken: string;
      backend: "actions" | "cdp";
    },
  ): Promise<void>;
  detachAgent(input: Epoch & { attachmentId: string }): Promise<void>;
  /** The page.capture result is written directly to the admitted route, never returned as JS bytes. */
  performAction(
    input: NativeDocumentRef & {
      channelId: string;
      attachmentId: string;
      actorToken: string;
      requestId: string;
      deadline: number;
      request: BrowserActionRequest;
    },
  ): Promise<
    | Exclude<BrowserActionResult, { type: "page.capture" | "surface.resume" }>
    | { type: "delivered" }
  >;
  applyViewerInput(
    input: NativeDocumentRef & {
      channelId: string;
      message: BrowserClientMessage;
    },
  ): Promise<void>;
  /**
   * The Host's `media.start` for a live tab, on the viewer channel it came on: native starts the
   * tab's JPEG producer under `stream` on the media uplink, or gives its producer the new budget.
   */
  startMedia(
    input: NativeTabRef & {
      channelId: string;
      stream: number;
      maxLongSide: number;
      maxFps: number;
      minGeneration?: number;
    },
  ): Promise<void>;
  /** The Host's `media.stop`: the producer of `stream` ends without telling the Host back. */
  stopMedia(input: Epoch & { stream: number }): Promise<void>;
  captureOnce(
    input: NativeDocumentRef & {
      channelId: string;
      requestId: string;
      attachmentId: string;
      format: "png" | "jpeg";
      quality?: number;
      clip?: { x: number; y: number; width: number; height: number };
    },
  ): Promise<string>;
  capturePreview?(
    input: Epoch & {
      surfaceId: string;
      maxWidth: number;
      quality: number;
      readonly expectedGeneration?: number;
      readonly expectedDocumentId?: string;
      readonly expectedUrl?: string;
    },
  ): Promise<{ base64: string; width: number; height: number } | { protected: true } | null>;
  /** Checks native attachment authority; releasing the last permit disables debugging. */
  authorizeCdp(
    input: Epoch & {
      channelId: string;
      actorToken: string;
      attachmentId: string;
    },
  ): Promise<{ attachmentId: string; filesRoot: string }>;
  openCdpPipe(input: NativeDocumentRef & { attachmentId: string }): Promise<string>;
  sendCdp(
    input: NativeDocumentRef & {
      pipeHandle: string;
      id: number;
      method: string;
      params: Readonly<Record<string, unknown>>;
    },
  ): Promise<unknown>;
  closeCdpPipe(input: Epoch & { pipeHandle: string }): Promise<void>;
  releaseCdp(input: Epoch & { attachmentId: string }): Promise<void>;
  stageChunk(
    input: Epoch & {
      sessionId: string;
      attachmentId: string;
      fileId: string;
      name: string;
      offset: number;
      data: string;
      size?: number;
    },
  ): Promise<{ fileId: string; complete: boolean }>;
  finishSessionFiles(input: Epoch & { sessionId: string }): Promise<void>;
  cancelDownload(input: Epoch & { sessionId: string; downloadId: string }): Promise<void>;
}

export type PhoneSurface = BrowserSurface & { readonly documentId: string };
