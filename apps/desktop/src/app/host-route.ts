import type { DeploymentId } from "@opensteer/core";
import {
  desktopHostLoginHeader,
  desktopHostTransportErrorHeader,
  parseDesktopHostRoute,
  parseDesktopHostStreamErrorRoute,
} from "@opensteer/protocol/desktop";
import type { DesktopHostTransport } from "../connections/host-transport.js";
import { admittedDesktopUi, desktopUrlOrigin } from "./app-protocol.js";

/**
 * The window UI's Host traffic: Opensteer's own UI or a Home's own UI, both
 * pages for the attached Home. Electron sets `initiatorOrigin` from the frame
 * that made the request, not from anything the page sends, so a framed app or
 * site cannot spend this Mac's Host credentials here, and each UI origin reaches
 * the Host only through its own origin's route (for a Home's own UI, only its
 * own Home while admitted).
 */
export async function forwardHostRoute(
  request: Request,
  transport: Pick<DesktopHostTransport, "forward"> &
    Partial<Pick<DesktopHostTransport, "takeStreamError">>,
  admitsHomeUi: (origin: string) => boolean = () => false,
  /** The login main names now for the Deployment, or null. */
  heldLogin: (deploymentId: DeploymentId) => string | null = () => null,
): Promise<Response> {
  const initiator = "initiatorOrigin" in request ? request.initiatorOrigin : undefined;
  const caller = admittedDesktopUi(initiator, admitsHomeUi);
  if (!caller || caller.origin !== desktopUrlOrigin(request.url))
    return new Response(null, { status: 403 });
  const streamErrorRequestId =
    request.method === "GET" ? parseDesktopHostStreamErrorRoute(request.url) : null;
  if (streamErrorRequestId !== null) {
    const code = (await transport.takeStreamError?.(streamErrorRequestId)) ?? null;
    return new Response(null, {
      status: 204,
      headers: code ? { [desktopHostTransportErrorHeader]: code } : {},
    });
  }
  const route = parseDesktopHostRoute(request.url);
  if (!route) return new Response(null, { status: 404 });
  if (caller.kind === "home" && route.deploymentId !== caller.deploymentId)
    return new Response(null, { status: 403 });
  // As when a connection drops, so what it carried still waits under its own login.
  const login = request.headers.get(desktopHostLoginHeader);
  if (login !== null && login !== heldLogin(route.deploymentId)) {
    void request.body?.cancel().catch(() => undefined);
    return new Response(null, {
      status: 502,
      headers: { [desktopHostTransportErrorHeader]: "unreachable" },
    });
  }
  return transport.forward(route.deploymentId, route.path, request);
}
