import { contextBridge, ipcRenderer } from "electron";

const messageChannel = "opensteer-media-encoder:message";
const eventChannel = "opensteer-media-encoder:event";

// Forward commands and transferred ports through the same ordered path.
ipcRenderer.on(messageChannel, (event, payload: unknown) => {
  const origin = window.location.origin;
  const targetOrigin = origin && origin !== "null" ? origin : "*";
  window.postMessage({ type: messageChannel, payload }, targetOrigin, event.ports);
});

contextBridge.exposeInMainWorld(
  "opensteerMediaEncoder",
  Object.freeze({
    sendEvent(event: unknown): void {
      ipcRenderer.send(eventChannel, event);
    },
  }),
);
