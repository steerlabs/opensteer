import {
  canonicalDesktopAppIdentity,
  desktopAppKey,
  type DesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import {
  driverAppIdentity,
  driverRequiresInputSeat,
  legacyPermissionsFromRemedies,
  physicalInputSeatMaxLeaseMs,
  type ComputerUseBridgeDriver,
  type ComputerUseHelperEvent,
  type ComputerUseHelperMethod,
  type DriverEvent,
  type DriverHelloResult,
  type PermissionRemedy,
  type PhysicalInputSeatLease,
} from "@opensteer/protocol";
import type { Socket } from "node:net";
import { ComputerUseHelperFailure } from "../helper-client.js";
import { ComputerUseDriverClient } from "./driver-client.js";
import type { PortableComputerUseStrategy } from "./strategy.js";

export interface PortableComputerUseDriverOptions {
  readonly strategy: PortableComputerUseStrategy;
  readonly clientVersion: string;
  readonly connect?: (endpoint: string) => Socket;
  readonly now?: () => number;
}

interface RequestOptions {
  readonly deadline?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** What only a Mac has; a Windows or Linux computer refuses it in these words. */
const appleOnly = new Set<ComputerUseHelperMethod>([
  "data.status",
  "data.request",
  "data.invoke",
  "imessage.account",
  "imessage.poll",
  "imessage.send",
  "point.pick",
  "view.open",
  "view.renew",
  "view.close",
  "view.activate",
]);

/**
 * A Windows or Linux computer's driver, behind the same bridge a Mac's helper
 * is behind.
 *
 * The Runner speaks the bridge's protocol-11 method names; this adapter says
 * each in protocol 12: identities go tagged, observations come back with their
 * identity folded to the stored spelling, permissions come back as the two
 * legacy flags *and* as structured remedies (`description()`), and an act takes
 * the Physical Input Seat first when the driver acts through the shared
 * pointer, naming the one app the act is for. Nothing here promises background
 * input: a driver that reports `sharedDesktopInput` acts only while it holds
 * the seat, and yields it the moment the person touches their own mouse or
 * keyboard.
 */
export class PortableComputerUseDriver {
  readonly #client: ComputerUseDriverClient;
  readonly #strategy: PortableComputerUseStrategy;
  readonly #events = new Set<(event: ComputerUseHelperEvent) => void>();
  readonly #changes = new Set<() => void>();
  /** The Run each open session belongs to, which its seat names. */
  readonly #sessionRuns = new Map<string, string | null>();
  #description: ComputerUseBridgeDriver | undefined;

  constructor(options: PortableComputerUseDriverOptions) {
    this.#strategy = options.strategy;
    this.#client = new ComputerUseDriverClient({
      endpoint: options.strategy.endpoint,
      clientVersion: options.clientVersion,
      ...(options.connect ? { connect: options.connect } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    this.#client.onEvent((event) => this.#receive(event));
    this.#client.onDisconnect(() => {
      this.#description = undefined;
      this.#sessionRuns.clear();
      for (const listener of this.#changes) listener();
    });
  }

  get strategy(): PortableComputerUseStrategy {
    return this.#strategy;
  }

  get connected(): boolean {
    return this.#client.connected;
  }

  /** The driver as a Runner reads it on `permissions.get`, once it has said hello. */
  description(): ComputerUseBridgeDriver | undefined {
    return this.#description;
  }

  /** Bridge events, in the protocol-11 shapes the Runner reads. */
  onEvent(listener: (event: ComputerUseHelperEvent) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  /** The description changed: a session locked, a remedy was granted, the seat moved. */
  onChanged(listener: () => void): () => void {
    this.#changes.add(listener);
    return () => this.#changes.delete(listener);
  }

  onDisconnect(listener: () => void): () => void {
    return this.#client.onDisconnect(listener);
  }

  async handshake(deadline?: number): Promise<DriverHelloResult> {
    const fresh = !this.#client.connected || this.#description === undefined;
    const hello = await this.#client.handshake(deadline);
    // Only a new connection's hello describes the driver; after that, its events and
    // answers do, so a later request never resets a seat or a remedy it already reported.
    if (!fresh) return hello;
    this.#describe({
      capabilities: hello.capabilities,
      remedies: hello.remedies,
      session: hello.session,
      seat: hello.seat,
    });
    return hello;
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  /** One bridge request, said in protocol 12. */
  async request(
    method: ComputerUseHelperMethod,
    params: unknown,
    options: RequestOptions = {},
  ): Promise<unknown> {
    if (appleOnly.has(method))
      throw new ComputerUseHelperFailure("unsupported", "This is only available on a Mac.");
    await this.handshake(options.deadline);
    switch (method) {
      case "permissions.get":
      case "permissions.request": {
        const result =
          method === "permissions.get"
            ? await this.#client.request("permissions.get", {}, options)
            : await this.#requestRemedy(options);
        this.#describe({ ...result, seat: this.#description?.seat ?? null });
        return {
          computerUseVersion: 2,
          permissions: legacyPermissionsFromRemedies(result.remedies),
        };
      }
      case "apps.installed": {
        const result = await this.#client.request("apps.installed", params, options);
        return {
          total: result.total,
          apps: result.apps.map(({ identity, ...app }) => ({
            ...app,
            identity: canonicalDesktopAppIdentity(identity),
          })),
        };
      }
      case "app.resolve": {
        const result = await this.#client.request("app.resolve", params, options);
        return {
          app: { ...result.app, identity: canonicalDesktopAppIdentity(result.app.identity) },
        };
      }
      case "session.open": {
        const open = params as { readonly sessionId: string; readonly runId?: string };
        const result = await this.#client.request("session.open", params, options);
        this.#sessionRuns.set(open.sessionId, open.runId ?? null);
        return result;
      }
      case "session.close": {
        const { sessionId } = params as { readonly sessionId: string };
        await this.#releaseSeatOf(sessionId, options);
        this.#sessionRuns.delete(sessionId);
        return await this.#client.request("session.close", params, options);
      }
      case "session.windows":
      case "session.windowsExisting":
        return await this.#client.request("session.windows", tagSessionApp(params), options);
      case "session.bind":
      case "session.bindExisting":
        return await this.#client.request("session.bind", tagSessionApp(params), options);
      case "session.observe": {
        const result = await this.#client.request(
          "session.observe",
          tagSessionApp(params),
          options,
        );
        const { transform: _transform, app, ...observation } = result.observation;
        return { observation: { ...observation, app: canonicalDesktopAppIdentity(app) } };
      }
      case "session.act": {
        const tagged = tagSessionApp(params) as {
          readonly sessionId: string;
          readonly app: { readonly identity: DesktopAppIdentity };
        };
        const seatLeaseId = await this.#takeSeat(tagged.sessionId, tagged.app.identity, options);
        return await this.#client.request(
          "session.act",
          seatLeaseId ? { ...tagged, seatLeaseId } : tagged,
          options,
        );
      }
      case "window.resolve": {
        const result = await this.#client.request("window.resolve", tagApp(params), options);
        return { ...result, app: result.app ? canonicalDesktopAppIdentity(result.app) : null };
      }
      case "view.windows":
        return await this.#client.request("view.windows", tagApp(params), options);
      case "display.resolve":
      case "display.start":
      case "display.demand":
      case "display.refresh":
      case "display.stop":
      case "display.input":
      case "display.input-reset":
        return await this.#client.request(method, params, options);
      default:
        throw new ComputerUseHelperFailure(
          "unsupported",
          "This computer's driver does not offer that.",
        );
    }
  }

  async #requestRemedy(options: RequestOptions) {
    // The protocol-11 pane names a macOS grant; a Windows or Linux driver is asked for the
    // first remedy it says it can raise a prompt for, and otherwise only re-read.
    const current = await this.#client.request("permissions.get", {}, options);
    const requestable = current.remedies.find((remedy) => remedy.requestable);
    if (!requestable) return current;
    return await this.#client.request("permissions.request", { remedy: requestable.code }, options);
  }

  /**
   * The seat this act rides on, or null for a driver that does not need one.
   *
   * The consent is exactly one app: the app this act's approval names. A seat
   * held for another app is re-taken for this one rather than widened, and a
   * seat another holder has is the driver's refusal (`busy`), not a wait.
   */
  async #takeSeat(
    sessionId: string,
    identity: DesktopAppIdentity,
    options: RequestOptions,
  ): Promise<string | null> {
    const description = this.#description;
    if (!description || !driverRequiresInputSeat(description.capabilities)) return null;
    const appKey = desktopAppKey(identity);
    const seat = description.seat;
    if (
      seat?.state === "held" &&
      seat.holder?.sessionId === sessionId &&
      seat.consent?.appKey === appKey &&
      seat.leaseId &&
      Date.parse(seat.consent?.expiresAt ?? "") > Date.now()
    )
      return seat.leaseId;
    const result = await this.#client.request(
      "seat.acquire",
      {
        sessionId,
        runId: this.#sessionRuns.get(sessionId) ?? null,
        consent: { scope: "app", appKey },
        ttlMs: physicalInputSeatMaxLeaseMs,
      },
      options,
    );
    this.#setSeat(result.seat);
    if (result.seat.state !== "held" || !result.seat.leaseId)
      throw new ComputerUseHelperFailure(
        "busy",
        "Another task is using the pointer and keyboard on this computer. Nothing was performed.",
      );
    return result.seat.leaseId;
  }

  async #releaseSeatOf(sessionId: string, options: RequestOptions): Promise<void> {
    const seat = this.#description?.seat;
    if (seat?.state !== "held" || seat.holder?.sessionId !== sessionId || !seat.leaseId) return;
    try {
      const result = await this.#client.request("seat.release", { leaseId: seat.leaseId }, options);
      this.#setSeat(result.seat);
    } catch {
      // The driver ends a holder's seat with its session either way.
    }
  }

  #receive(event: DriverEvent): void {
    switch (event.event) {
      case "desktop.session":
        if (this.#description)
          this.#describe({ ...this.#description, session: event.params.session });
        return;
      case "permissions.changed":
        if (this.#description)
          this.#describe({ ...this.#description, remedies: event.params.remedies });
        return;
      case "seat.changed":
        this.#setSeat(event.params.seat);
        return;
      case "session.stopped":
        this.#emit({
          event: "session.stopped",
          params: {
            sessionId: event.params.sessionId,
            // The person taking their pointer back is the person stopping the task there.
            reason: event.params.reason === "app-quit" ? "app-quit" : "user",
          },
        } as ComputerUseHelperEvent);
        return;
      default:
        this.#emit(event as ComputerUseHelperEvent);
    }
  }

  #emit(event: ComputerUseHelperEvent): void {
    for (const listener of this.#events) listener(event);
  }

  #setSeat(seat: PhysicalInputSeatLease): void {
    if (this.#description) this.#describe({ ...this.#description, seat });
  }

  #describe(input: {
    readonly capabilities: ComputerUseBridgeDriver["capabilities"];
    readonly remedies: readonly PermissionRemedy[];
    readonly session: ComputerUseBridgeDriver["session"];
    readonly seat: PhysicalInputSeatLease | null;
  }): void {
    this.#description = {
      protocolVersion: 12,
      capabilities: input.capabilities,
      remedies: [...input.remedies],
      session: input.session,
      seat: input.seat,
    };
    for (const listener of this.#changes) listener();
  }
}

/** A session call's app, with its identity in the tagged v12 spelling. */
function tagSessionApp(params: unknown): unknown {
  if (typeof params !== "object" || params === null || !("app" in params)) return params;
  const { app } = params as { readonly app: { readonly identity: DesktopAppIdentity } };
  return { ...params, app: { ...app, identity: driverAppIdentity(app.identity) } };
}

/** A call naming an app directly, with that app in the tagged v12 spelling. */
function tagApp(params: unknown): unknown {
  if (typeof params !== "object" || params === null || !("app" in params)) return params;
  const { app } = params as { readonly app: DesktopAppIdentity };
  return { ...params, app: driverAppIdentity(app) };
}
