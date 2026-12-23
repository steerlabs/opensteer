import type { PhoneBrowserNativePort as WebViewPort } from "../../modules/phone-browser/types.js";
import type { PhoneConnectionPort } from "../platform/phone-connection.js";
import type { PhoneBrowserNativeEvent, PhoneBrowserNativePort } from "./native-port.js";

import { invokePhoneBrowser, wrappedPhoneBrowserViews } from "./iphone-port.js";

export function composeAndroidBrowserPort(
  views: Omit<WebViewPort, "onEvent"> & Pick<PhoneBrowserNativePort, "onEvent">,
  connection: PhoneConnectionPort,
): PhoneBrowserNativePort {
  const invoke = <Result>(operation: () => Promise<Result>) => invokePhoneBrowser(operation, true);
  return {
    ...wrappedPhoneBrowserViews(views, invoke),
    async initialize(input) {
      const identity = await invoke(() => views.initialize(input));
      return { ...identity, epoch: views.currentEpoch?.() ?? identity.epoch ?? input.epoch };
    },
    async qualify(input) {
      await invoke(() => views.qualify(input));
      const qualification = await invoke(() => connection.initialize(input));
      const epoch = views.currentEpoch?.() ?? qualification.epoch ?? input.epoch;
      return { ...qualification, epoch };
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
          if (event.type === "relayCommand") void operation.catch(() => undefined);
          else await operation;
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
    performAction: (input) => invoke(() => views.performAction(input)),
    applyViewerInput: (input) => invoke(() => views.applyViewerInput(input)),
    startMedia: (input) => invoke(() => views.startMedia(input)),
    stopMedia: (input) => invoke(() => views.stopMedia(input)),
    attachAgent: (input) => invoke(() => views.attachAgent(input)),
    detachAgent: (input) => invoke(() => views.detachAgent(input)),
    authorizeCdp: (input) => invoke(() => views.authorizeCdp(input)),
    openCdpPipe: (input) => invoke(() => views.openCdpPipe(input)),
    sendCdp: (input) => invoke(() => views.sendCdp(input)),
    closeCdpPipe: (input) => invoke(() => views.closeCdpPipe(input)),
    releaseCdp: (input) => invoke(() => views.releaseCdp(input)),
  };
}
