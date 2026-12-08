import { copyText } from "@opensteer/shared/clipboard";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import type { ToastApi } from "../toast.js";

export async function copyLink(url: string, toast: ToastApi): Promise<void> {
  const clipboard = desktopBridge()?.clipboard;
  // The workspace document can be unfocused while a native page owns the keyboard.
  const copied = clipboard
    ? await clipboard.writeText(url).then(
        () => true,
        () => false,
      )
    : await copyText(url);
  if (copied) toast.success("Link copied");
  else toast.error("Copy was blocked. Select the link to copy it.");
}
