import { forwardRef, type ComponentProps, type MouseEvent } from "react";
import { desktopBridge } from "../desktop/desktop-bridge.js";

/**
 * A normal browser link that crosses the Electron renderer boundary through
 * desktop main. Main validates the destination before asking the operating
 * system to open it; web sessions retain ordinary anchor behavior.
 */
export const ExternalLink = forwardRef<
  HTMLAnchorElement,
  Omit<ComponentProps<"a">, "href" | "onClick" | "ref" | "rel" | "target"> & {
    readonly href: string;
    /** A provider's sign-in page: the app opens it where the provider can return to it. */
    readonly authorization?: boolean;
    /** Runs inside the press, so it may use what only a person's gesture allows. */
    readonly onOpen?: () => void;
    readonly onOpenError?: (reason: unknown) => void;
  }
>(function ExternalLink({ authorization = false, href, onOpen, onOpenError, ...props }, ref) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    onOpen?.();
    const bridge = desktopBridge();
    if (!bridge) return;
    event.preventDefault();
    // An older app has no opener of its own for a sign-in; it opens as any page does.
    const opened =
      authorization && bridge.openAuthorizationUrl
        ? bridge.openAuthorizationUrl({ url: href })
        : bridge.openExternalUrl({ url: href });
    void opened.catch((reason: unknown) => {
      if (onOpenError) onOpenError(reason);
      else globalThis.reportError(reason);
    });
  };

  return <a {...props} href={href} onClick={open} ref={ref} rel="noreferrer" target="_blank" />;
});
