import type {
  ConnectOperationId,
  PersonalHostAccessRouteEnvelope,
} from "@opensteer/control-plane-protocol";
import type { NativePersonalRemoteHostControl } from "./personal-host-control.js";
import type {
  PersonalHostConnectProjection,
  PersonalHostConnectProjectionSink,
  PersonalHostConnectRouteSource,
  PersonalHostRuntimeRecord,
} from "./personal-host-runtime.js";

/** What Remote access asks of a Home. Each call names the Home it is for, the one its work began
 * with: another may run in its place by now, and must not be the one that is changed. */
export class DesktopPersonalHostRemoteAdapter
  implements PersonalHostConnectRouteSource, PersonalHostConnectProjectionSink
{
  readonly #host: Pick<
    NativePersonalRemoteHostControl,
    "configure" | "publishConnectProjection" | "revokeConnectResource" | "status"
  >;

  constructor(
    host: Pick<
      NativePersonalRemoteHostControl,
      "configure" | "publishConnectProjection" | "revokeConnectResource" | "status"
    >,
  ) {
    this.#host = host;
  }

  async configureConnect(
    home: PersonalHostRuntimeRecord,
    routeOrigin: string,
  ): Promise<PersonalHostAccessRouteEnvelope> {
    const status = await this.#host.configure(home, {
      mode: "connect",
      routeOrigin,
      schemaVersion: 1,
    });
    if (status.mode !== "connect" || !status.route) {
      throw new Error("Personal Host did not commit the signed Connect route.");
    }
    return status.route;
  }

  async disableConnect(home: PersonalHostRuntimeRecord): Promise<void> {
    const status = await this.#host.configure(home, {
      mode: "off",
      routeOrigin: null,
      schemaVersion: 1,
    });
    if (status.mode !== "off" || status.route !== null) {
      throw new Error("Personal Host did not revoke its remote route.");
    }
  }

  configureConnectPrivate(home: PersonalHostRuntimeRecord, routeOrigin: string) {
    return this.#host.configure(home, { mode: "private", routeOrigin, schemaVersion: 1 });
  }

  async publish(projection: PersonalHostConnectProjection): Promise<void> {
    await this.#host.publishConnectProjection(projection.authority, {
      ...(projection.connector ? { connector: projection.connector } : {}),
      expectedAccessRoute: projection.accessRoute,
      schemaVersion: 2,
      state: projection.state,
    });
  }

  async revokeConnectResource(
    home: PersonalHostRuntimeRecord,
    operationId: ConnectOperationId,
  ): Promise<void> {
    await this.#host.revokeConnectResource(home, {
      hostInstanceId: home.discovery.hostInstanceId,
      operationId,
    });
  }

  status(home: PersonalHostRuntimeRecord) {
    return this.#host.status(home);
  }
}
