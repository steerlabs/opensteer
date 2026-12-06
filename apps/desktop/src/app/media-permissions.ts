import type { Session, WebContents } from "electron";
import { admittedDesktopUi, desktopUrlOrigin } from "./app-protocol.js";
import type { DesktopAppOriginPolicy } from "./navigation-policy.js";
import type { DesktopUsbDeviceAccess } from "./usb-device-access.js";

/**
 * Window permissions for Opensteer's own UI and the currently admitted Home UI:
 * audio-only microphone (for dictation/voice as the person's hands), sanitized
 * clipboard write, and notifications. Camera, video, display-capture, clipboard
 * read, and any unadmitted Home UI are refused; USB remains stock-only.
 */
export function configureDesktopPermissions(
  session: Pick<Session, "setPermissionCheckHandler" | "setPermissionRequestHandler">,
  _policy: DesktopAppOriginPolicy,
  usbDevices: Pick<DesktopUsbDeviceAccess, "permitsRequest"> | null,
  askMicrophone: () => Promise<boolean>,
  admitsHomeUi?: (origin: string) => boolean,
): void {
  const admittedOrigin = (value: string | undefined): string | null => {
    if (!value) return null;
    try {
      const parsed = new URL(value);
      if (parsed.pathname !== "" && parsed.pathname !== "/") return null;
      if (parsed.search || parsed.hash) return null;
    } catch {
      return null;
    }
    return admittedDesktopUi(value, admitsHomeUi)?.origin ?? null;
  };
  const ownPage = (
    contents: WebContents | null,
    mainFrame: boolean,
    url: string,
  ): string | null => {
    if (contents === null || contents.isDestroyed() || !mainFrame) return null;
    const page = admittedDesktopUi(contents.getURL(), admitsHomeUi);
    const requested = admittedDesktopUi(url, admitsHomeUi);
    return page !== null && requested !== null && page.origin === requested.origin
      ? page.origin
      : null;
  };
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (permission === "usb") return usbDevices?.permitsRequest(origin) ?? false;
    const pageOrigin = ownPage(contents, details.isMainFrame, details.requestingUrl ?? "");
    return (
      pageOrigin !== null &&
      admittedOrigin(origin) === pageOrigin &&
      (permission === "clipboard-sanitized-write" ||
        // The app's own pages may check that they can show a notification.
        permission === "notifications" ||
        (permission === "media" && details.mediaType === "audio"))
    );
  });
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const pageOrigin = ownPage(contents, details.isMainFrame, details.requestingUrl);
    const securityMatches =
      !("securityOrigin" in details) || admittedOrigin(details.securityOrigin) === pageOrigin;
    if (permission === "clipboard-sanitized-write" || permission === "notifications") {
      callback(
        pageOrigin !== null &&
          desktopUrlOrigin(details.requestingUrl) === pageOrigin &&
          securityMatches,
      );
      return;
    }
    if (
      permission !== "media" ||
      !("mediaTypes" in details) ||
      details.mediaTypes?.length !== 1 ||
      details.mediaTypes[0] !== "audio" ||
      pageOrigin === null ||
      !("securityOrigin" in details) ||
      !securityMatches
    ) {
      callback(false);
      return;
    }
    // Consent may outlive navigation, Home UI revocation, or renderer destruction.
    void askMicrophone().then(
      (granted) =>
        callback(
          granted && ownPage(contents, details.isMainFrame, details.requestingUrl) === pageOrigin,
        ),
      () => callback(false),
    );
  });
}
