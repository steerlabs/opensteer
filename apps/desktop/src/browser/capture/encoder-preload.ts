/**
 * Sandboxed preload for the warm hidden Electron media encoder window.
 * Exposes ONLY two frozen bridge methods (control command listener and status
 * event emitter) and forwards transferred `MessagePort`s into the isolated
 * `opensteer-internal://media-encoder` page via `window.postMessage` (Electron's
 * documented pattern, since `contextBridge` cannot transfer `MessagePort`s).
 * Zero Node access.
 */

import { contextBridge, ipcRenderer } from "electron";

const startChannel = "opensteer-media-encoder:start";
const commandChannel = "opensteer-media-encoder:command";
const eventChannel = "opensteer-media-encoder:event";

ipcRenderer.on(startChannel, (event, payload: unknown) => {
  const port = event.ports[0];
  if (!port) return;
  const targetOrigin =
    window.location.origin && window.location.origin !== "null" ? window.location.origin : "*";
  window.postMessage({ type: startChannel, payload }, targetOrigin, [port]);
});

contextBridge.exposeInMainWorld(
  "opensteerMediaEncoder",
  Object.freeze({
    onCommand(listener: (command: unknown) => void): void {
      ipcRenderer.on(commandChannel, (_event, command: unknown) => listener(command));
    },
    sendEvent(event: unknown): void {
      ipcRenderer.send(eventChannel, event);
    },
  }),
);
