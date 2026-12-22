import { type NativeModule, requireNativeModule, requireNativeView } from "expo";
import type * as Browser from "./types";

export type * from "./types";

type PhoneBrowserModule = InstanceType<
  typeof NativeModule<{
    event: (event: Browser.PhoneBrowserNativeEvent) => void;
  }>
> &
  Omit<Browser.PhoneBrowserNativePort, "onEvent">;

const native = requireNativeModule<PhoneBrowserModule>("PhoneBrowser");
export const phoneBrowser: Browser.PhoneBrowserNativePort = {
  initialize: (input) => native.initialize(input),
  ...(typeof native.qualify === "function"
    ? {
        qualify: (input: Parameters<NonNullable<typeof native.qualify>>[0]) =>
          native.qualify!(input),
      }
    : {}),
  fence: (reason) => native.fence(reason),
  ...(typeof native.currentEpoch === "function"
    ? { currentEpoch: () => native.currentEpoch!() }
    : {}),
  ...(typeof native.currentLifecycle === "function"
    ? { currentLifecycle: () => native.currentLifecycle!() }
    : {}),
  setForeground: (input) => native.setForeground(input),
  ensureProfile: (input) => native.ensureProfile(input),
  listProfiles: (input) => native.listProfiles(input),
  eraseProfile: (input) => native.eraseProfile(input),
  eraseDeployment: (input) => native.eraseDeployment(input),
  createLocalTab: (input) => native.createLocalTab(input),
  createTab: (input) => native.createTab(input),
  destroyTab: (input) => native.destroyTab(input),
  suspendTab: (input) => native.suspendTab(input),
  resumeTab: (input) => native.resumeTab(input),
  mountTab: (input) => native.mountTab(input),
  unmountTab: (input) => native.unmountTab(input),
  resizeTab: (input) => native.resizeTab(input),
  navigate: (input) => native.navigate(input),
  respondDialog: (input) => native.respondDialog(input),
  respondUpload: (input) => native.respondUpload(input),
  attachAgent: (input) => native.attachAgent(input),
  detachAgent: (input) => native.detachAgent(input),
  authorizeCdp: (input) => native.authorizeCdp(input),
  openCdpPipe: (input) => native.openCdpPipe(input),
  sendCdp: (input) => native.sendCdp(input),
  closeCdpPipe: (input) => native.closeCdpPipe(input),
  releaseCdp: (input) => native.releaseCdp(input),
  performAction: (input) => native.performAction(input),
  applyViewerInput: (input) => native.applyViewerInput(input),
  startMedia: (input) => native.startMedia(input),
  stopMedia: (input) => native.stopMedia(input),
  captureOnce: (input) => native.captureOnce(input),
  capturePreview: (input) =>
    typeof native.capturePreview === "function"
      ? native.capturePreview(input)
      : Promise.resolve(null),
  stageChunk: (input) => native.stageChunk(input),
  finishSessionFiles: (input) => native.finishSessionFiles(input),
  cancelDownload: (input) => native.cancelDownload(input),
  onEvent(listener) {
    let active = true;
    const subscription = native.addListener("event", (event) => {
      if (active) void listener(event).catch(() => undefined);
    });
    return () => {
      active = false;
      subscription.remove();
    };
  },
};
export const PhoneBrowserHost = requireNativeView<Browser.PhoneBrowserHostProps>(
  "PhoneBrowser",
  "PhoneBrowserHost",
);
export const PhoneBrowserPicture = requireNativeView<Browser.PhoneBrowserPictureProps>(
  "PhoneBrowser",
  "PhoneBrowserPicture",
);
export const PhoneBrowserDownload = requireNativeView<Browser.PhoneBrowserDownloadProps>(
  "PhoneBrowser",
  "PhoneBrowserDownload",
);
