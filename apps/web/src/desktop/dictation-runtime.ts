import { observePageVisibility, pageVisible } from "../page-visibility.js";
import { DictationController } from "@opensteer/client/dictation";
import type { DictationPort } from "@opensteer/protocol/dictation";

export function installDictation(port: DictationPort | undefined): DictationController | null {
  if (!port) return null;
  const controller = new DictationController({ port, createId: () => crypto.randomUUID() });
  const refresh = () => {
    if (pageVisible()) void controller.refresh();
  };
  void controller.refresh();
  window.addEventListener("focus", refresh);
  const stop = observePageVisibility(refresh);
  window.addEventListener(
    "pagehide",
    () => {
      controller.dispose();
      window.removeEventListener("focus", refresh);
      stop();
    },
    { once: true },
  );
  return controller;
}
