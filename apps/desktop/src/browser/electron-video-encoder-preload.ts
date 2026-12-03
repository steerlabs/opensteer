import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

const commandChannel = "opensteer:video-encoder:command";
const eventChannel = "opensteer:video-encoder:event";

contextBridge.exposeInMainWorld("__opensteerVideoEncoder", {
  onCommand(listener: (command: unknown) => void): () => void {
    const wrapped = (_event: IpcRendererEvent, command: unknown) => {
      listener(command);
    };
    ipcRenderer.on(commandChannel, wrapped);
    return () => {
      ipcRenderer.off(commandChannel, wrapped);
    };
  },
  sendEvent(event: unknown): void {
    ipcRenderer.send(eventChannel, event);
  },
});
