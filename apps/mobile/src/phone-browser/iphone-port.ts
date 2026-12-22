import {
  BrowserActionErrorCodeSchema,
  type BrowserActionErrorCode,
} from "@opensteer/protocol/browser-actions";
import type { PhoneBrowserNativePort as WebViewPort } from "../../modules/phone-browser/types.js";
import type { IphoneBrowserConnectionPort } from "../iphone-apps/browser-transport.js";
import { phoneBrowserDescriptor } from "./descriptor.js";
import {
  PhoneBrowserError,
  type PhoneBrowserNativeEvent,
  type PhoneBrowserNativePort,
} from "./native-port.js";

export function composeIphoneBrowserPort(
  views: Omit<WebViewPort, "onEvent"> & Pick<PhoneBrowserNativePort, "onEvent">,
  connection: IphoneBrowserConnectionPort,
): PhoneBrowserNativePort {
  const unsupported = async (): Promise<never> => {
    throw new PhoneBrowserError(
      "unsupported-operation",
      "This browser uses typed actions, not CDP.",
    );
  };
  const invoke = invokePhoneBrowser;
  return {
    ...wrappedPhoneBrowserViews(views, invoke),
    initialize: (input) => invoke(() => views.initialize(input)),
    async qualify(input) {
      const qualification = await invoke(() => views.qualify!(input));
      const descriptor = phoneBrowserDescriptor(qualification);
      if (descriptor) await invoke(() => connection.configure({ ...input, descriptor }));
      const epoch = views.currentEpoch?.();
      return epoch === undefined ? qualification : { ...qualification, epoch };
    },
    fence: (reason) => connection.fence(reason),
    async setForeground(input) {
      if (input.active) {
        await invoke(() => views.setForeground(input));
        await invoke(() => connection.setForeground(input));
      } else {
        await invoke(() => connection.setForeground(input));
        await invoke(() => views.setForeground(input));
      }
    },
    onEvent(listener) {
      let active = true;
      let pending = Promise.resolve();
      let lifecyclePending = Promise.resolve();
      const receive = (event: PhoneBrowserNativeEvent): Promise<void> => {
        // A person opening a new window cannot wait behind a blocked remote send.
        if (active && event.type === "popup" && event.isPersonOwned) return listener(event);
        // Lifecycle transitions (foreground/background) stay serialized with each other without
        // waiting behind a stalled remote send or Host reconnect inventory RPC.
        if (event.type === "lifecycle") {
          const next = lifecyclePending.then(async () => {
            if (active) await listener(event);
          });
          lifecyclePending = next.catch(() => undefined);
          return next;
        }
        const next = pending.then(async () => {
          if (!active) return;
          const operation = listener(event);
          if (
            event.type === "relayCommand" &&
            event.message.type === "browser.client-message" &&
            event.message.message.type === "agent.action"
          ) {
            void operation.catch(() => undefined);
          } else await operation;
        });
        pending = next.catch(() => undefined);
        return next;
      };
      const stopViews = views.onEvent(receive);
      const stopConnection = connection.onEvent(receive);
      return () => {
        active = false;
        stopViews();
        stopConnection();
      };
    },
    verifyAttach: (input) => invoke(() => connection.verifyAttach(input)),
    commitAttach: (input) => invoke(() => connection.commitAttach(input)),
    sendRelay: (input) => invoke(() => connection.sendRelay(input)),
    closeChannel: (input) => invoke(() => connection.closeChannel(input)),
    attachAgent: (input) => invoke(() => connection.attachAgent(input)),
    detachAgent: (input) => invoke(() => connection.detachAgent(input)),
    performAction: (input) => invoke(() => views.performAction(input)),
    applyViewerInput: (input) => invoke(() => views.applyViewerInput(input)),
    startMedia: (input) => invoke(() => views.startMedia(input)),
    stopMedia: (input) => invoke(() => views.stopMedia(input)),
    authorizeCdp: unsupported,
    openCdpPipe: unsupported,
    sendCdp: unsupported,
    closeCdpPipe: unsupported,
    releaseCdp: unsupported,
  };
}

// These operations have the same native interface on both phones. Keep the list
// explicit so adding a required operation also requires adding its wrapper.
export function wrappedPhoneBrowserViews(
  views: Omit<WebViewPort, "onEvent">,
  invoke: <Result>(operation: () => Promise<Result>) => Promise<Result>,
): Pick<
  PhoneBrowserNativePort,
  | "ensureProfile"
  | "listProfiles"
  | "eraseProfile"
  | "eraseDeployment"
  | "createLocalTab"
  | "createTab"
  | "destroyTab"
  | "suspendTab"
  | "resumeTab"
  | "mountTab"
  | "unmountTab"
  | "resizeTab"
  | "navigate"
  | "respondDialog"
  | "respondUpload"
  | "captureOnce"
  | "stageChunk"
  | "finishSessionFiles"
  | "cancelDownload"
  | "capturePreview"
  | "currentEpoch"
  | "currentLifecycle"
> {
  const capturePreview = views.capturePreview?.bind(views);
  const currentEpoch = views.currentEpoch?.bind(views);
  const currentLifecycle = views.currentLifecycle?.bind(views);
  return {
    ensureProfile: (input) => invoke(() => views.ensureProfile(input)),
    listProfiles: (input) => invoke(() => views.listProfiles(input)),
    eraseProfile: (input) => invoke(() => views.eraseProfile(input)),
    eraseDeployment: (input) => invoke(() => views.eraseDeployment(input)),
    createLocalTab: (input) => invoke(() => views.createLocalTab(input)),
    createTab: (input) => invoke(() => views.createTab(input)),
    destroyTab: (input) => invoke(() => views.destroyTab(input)),
    suspendTab: (input) => invoke(() => views.suspendTab(input)),
    resumeTab: (input) => invoke(() => views.resumeTab(input)),
    mountTab: (input) => invoke(() => views.mountTab(input)),
    unmountTab: (input) => invoke(() => views.unmountTab(input)),
    resizeTab: (input) => invoke(() => views.resizeTab(input)),
    navigate: (input) => invoke(() => views.navigate(input)),
    respondDialog: (input) => invoke(() => views.respondDialog(input)),
    respondUpload: (input) => invoke(() => views.respondUpload(input)),
    captureOnce: (input) => invoke(() => views.captureOnce(input)),
    stageChunk: (input) => invoke(() => views.stageChunk(input)),
    finishSessionFiles: (input) => invoke(() => views.finishSessionFiles(input)),
    cancelDownload: (input) => invoke(() => views.cancelDownload(input)),
    ...(capturePreview ? { capturePreview: (input) => invoke(() => capturePreview(input)) } : {}),
    ...(currentEpoch ? { currentEpoch } : {}),
    ...(currentLifecycle ? { currentLifecycle } : {}),
  };
}

const browserErrorWords = {
  "device-access-off": "Browser access is off on this phone.",
  "device-offline": "The phone is not connected.",
  "unsupported-operation": "This phone's browser does not support this operation.",
  "target-suspended": "The browser tab is suspended.",
  "target-closed": "The browser tab is closed.",
  "stale-document": "The browser page has changed.",
  "stale-geometry": "The drawn page geometry changed.",
  ambiguous: "More than one browser target matched.",
  "not-found": "The browser target could not be found.",
  "not-actionable": "The browser cannot perform this action in its current state.",
  "dialog-open": "A dialog is open on this page.",
  "stale-dialog": "The dialog is no longer open.",
  timeout: "The phone's browser did not respond in time.",
  forbidden: "The phone's browser refused access to this operation.",
  "too-large": "The browser operation exceeded its size limit.",
  "outcome-unknown": "The phone's browser could not confirm the outcome.",
} satisfies Record<BrowserActionErrorCode, string>;

// Swift exposes the refusal directly. Android can also carry its original reason
// as the message after translating the code at the Expo boundary.
const nativeRefusals: ReadonlyMap<string, readonly [BrowserActionErrorCode, string]> = new Map([
  ["stale-epoch", ["target-suspended", "The phone's browser connection has changed."]],
  ["foreground-required", ["target-suspended", "Open Opensteer on the phone to use its browser."]],
  ["browser-unavailable", ["target-suspended", "The phone's browser is temporarily unavailable."]],
  ["busy", ["target-suspended", "The phone's browser is busy."]],
  ["unavailable", ["target-suspended", "The phone's browser connection is unavailable."]],
  ["host-unreachable", ["target-suspended", "The phone can’t reach Opensteer."]],
  ["not-prepared", ["target-suspended", "The phone's browser connection is not ready."]],
  ["retired-stream", ["target-suspended", "The phone's browser stream has changed."]],
  ["lease-expired", ["target-suspended", "The phone's browser connection expired."]],
  ["stale-chooser", ["stale-document", "The file chooser is no longer open."]],
  ["stale-input", ["stale-document", "The input no longer applies to this page."]],
  ["stale-presentation", ["stale-document", "The browser presentation has changed."]],
  ["stale-frame", ["stale-document", "The browser frame has changed."]],
  ["helper-not-ready", ["not-actionable", "The browser page is not ready for this action."]],
  ["host-not-ready", ["not-actionable", "The browser view is not ready to display."]],
  ["target-not-ready", ["not-actionable", "The browser tab is not ready for this action."]],
  ["capture-busy", ["not-actionable", "A browser capture is already running."]],
  ["capture-failed", ["not-actionable", "The phone could not capture the browser page."]],
  ["picker-busy", ["not-actionable", "A file picker is already open on the phone."]],
  ["file-not-ready", ["not-actionable", "The staged browser file is not ready."]],
  ["download-failed", ["not-actionable", "The phone could not download the browser file."]],
  ["navigation-failed", ["not-actionable", "The browser could not load the page."]],
  ["cdp-command-failed", ["not-actionable", "The browser could not complete the CDP command."]],
  ["tab-exists", ["not-actionable", "This browser tab already exists."]],
  ["cancelled", ["not-actionable", "The phone cancelled the browser operation."]],
  ["invalid-argument", ["not-actionable", "The phone's browser received an invalid argument."]],
  ["invalid-url", ["not-actionable", "The phone's browser received an invalid address."]],
  ["invalid-viewport", ["not-actionable", "The browser operation used an invalid viewport."]],
  ["invalid-file", ["not-actionable", "The staged browser file is invalid."]],
  ["invalid-offset", ["not-actionable", "The staged browser file has an invalid offset."]],
  ["invalid-wire", ["not-actionable", "The phone received an invalid browser request."]],
  ["invalid-frame", ["not-actionable", "The phone received an invalid browser frame."]],
  ["protocol-error", ["not-actionable", "The phone's browser protocol request failed."]],
  ["ambiguous-target", ["ambiguous", browserErrorWords.ambiguous]],
  ["channel-gone", ["target-closed", "The browser channel is closed."]],
  ["unsupported", ["unsupported-operation", browserErrorWords["unsupported-operation"]]],
  [
    "debugging-still-accessible",
    ["unsupported-operation", "The phone could not secure browser debugging."],
  ],
  ["probe-failed", ["unsupported-operation", "The phone could not verify its browser support."]],
  ["full", ["too-large", "The phone's browser has reached its connection limit."]],
  [
    "profile-manifest-full",
    ["too-large", "The phone has reached its browser profile storage limit."],
  ],
  [
    "profile-storage-missing",
    ["forbidden", "The browser profile's storage is missing from this phone."],
  ],
  ["profile-missing", ["forbidden", "The browser profile is missing from this phone."]],
  [
    "profile-binding-mismatch",
    ["forbidden", "The browser profile does not belong to this phone's browser storage."],
  ],
  ["profile-deleted", ["forbidden", "The browser profile was deleted."]],
  ["profile-erasing", ["forbidden", "The browser profile is being erased."]],
  ["profile-unavailable", ["forbidden", "The browser profile is unavailable on this phone."]],
  ["profile-manifest-missing", ["forbidden", "The phone's browser profile manifest is missing."]],
  [
    "profile-manifest-corrupt",
    ["forbidden", "The phone could not read its browser profile manifest."],
  ],
  [
    "identity-unavailable",
    ["forbidden", "The phone's browser connection identity is unavailable."],
  ],
  ["invalid-target", ["forbidden", "The phone could not verify the browser target."]],
  ["invalid-ticket", ["forbidden", "The phone could not verify the browser ticket."]],
  ["unverified-ticket", ["forbidden", "The browser ticket has not been verified."]],
  ["already-used", ["forbidden", "The browser ticket was already used."]],
  ["retired-ticket", ["forbidden", "The browser ticket has expired."]],
  ["retired-permit", ["forbidden", "The browser operation permit has expired."]],
  ["retired-capability", ["forbidden", "The browser operation is no longer authorized."]],
  ["retired-capture", ["forbidden", "The browser capture is no longer authorized."]],
  ["invalid-key", ["forbidden", "The phone could not verify the browser connection key."]],
  ["epoch-exhausted", ["forbidden", "The phone's browser connection must be restarted."]],
  ["erasure-pending", ["forbidden", "Browser data erasure is pending on the phone."]],
  ["erasure-unavailable", ["forbidden", "Browser data erasure is unavailable on the phone."]],
  [
    "profile-manifest-write-failed",
    ["outcome-unknown", "The phone could not save its browser profile manifest."],
  ],
  [
    "profile-clear-failed",
    ["outcome-unknown", "The phone could not confirm that the browser profile was cleared."],
  ],
  [
    "profile-erasure-failed",
    ["outcome-unknown", "The phone could not confirm that the browser profile was erased."],
  ],
  ["file-cleanup-failed", ["outcome-unknown", "The phone could not confirm browser file cleanup."]],
  ["native-failure", ["outcome-unknown", browserErrorWords["outcome-unknown"]]],
  ["failed", ["outcome-unknown", browserErrorWords["outcome-unknown"]]],
]);

const popupCdpRefusal =
  "A page opened this tab and this phone cannot hand it to an agent; open its address in a new tab instead.";

export async function invokePhoneBrowser<Result>(
  operation: () => Promise<Result>,
  android = false,
): Promise<Result> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof PhoneBrowserError) throw error;
    if (
      typeof error !== "object" ||
      error === null ||
      !("code" in error) ||
      typeof error.code !== "string"
    )
      throw error;
    const message = "message" in error ? error.message : undefined;
    const refusalReason =
      android && typeof message === "string" && nativeRefusals.has(message)
        ? message
        : nativeRefusals.has(error.code)
          ? error.code
          : undefined;
    const refusal = refusalReason !== undefined ? nativeRefusals.get(refusalReason) : undefined;
    if (refusal) throw new PhoneBrowserError(refusal[0], refusal[1], refusalReason);
    const code = BrowserActionErrorCodeSchema.safeParse(error.code);
    if (!code.success) throw error;
    throw new PhoneBrowserError(
      code.data,
      code.data === "unsupported-operation" && message === popupCdpRefusal
        ? popupCdpRefusal
        : browserErrorWords[code.data],
    );
  }
}
