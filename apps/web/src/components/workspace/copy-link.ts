import { copyText } from "@opensteer/shared/clipboard";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import type { PopUps } from "../pop-up.js";

export async function copyLink(url: string, popUps: PopUps): Promise<void> {
  const clipboard = desktopBridge()?.clipboard;
  // The workspace document can be unfocused while a native page owns the keyboard.
  const copied = clipboard
    ? await clipboard.writeText(url).then(
        () => true,
        () => false,
      )
    : await copyText(url);
  if (copied) popUps.done("Link copied");
  else popUps.failed("Copy was blocked. Select the link to copy it.");
}
