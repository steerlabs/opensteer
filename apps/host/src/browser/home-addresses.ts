import { isLoopbackHostname, OpensteerError } from "@opensteer/core";
import { ThisHomeAddressSet } from "@opensteer/shared/homeAddress";

/**
 * Addresses a client can dial, in order. Only a Mac and a Cloud Computer have
 * Personal remote access. A Mac also answers on loopback. A Cloud Computer's
 * canonical origin identifies it in signed documents but never accepts clients.
 */
export function homeConnectionOrigins(
  canonicalOrigin: string,
  personalRemoteAccess: boolean,
  route: string | null,
): [string, ...string[]] {
  if (!personalRemoteAccess) return [canonicalOrigin];
  if (isLoopbackHostname(new URL(canonicalOrigin).hostname))
    return route ? [canonicalOrigin, route] : [canonicalOrigin];
  if (route) return [route];
  throw new OpensteerError({
    code: "conflict",
    message: "The Cloud Computer’s Connect address is not ready yet.",
    retryable: true,
  });
}

/**
 * The addresses of this Home, which the Host alone decides: its canonical origin, its current
 * remote route's origin, and loopback on the ports this Host listens on itself (a loopback
 * address on any other port is a dev server, not this Home). Rule 1 (`authorizePageAddress`)
 * keeps a tab an agent drives off them; sign-in admission (`sign-in-admission.ts`) refuses their
 * sites; every attach ticket carries them to the browser (`browser-ticket.ts`).
 *
 * `current()` reads nothing: the route is held from the last `refresh()`, which runs at startup
 * and after every change of the route (`PersonalRemoteAccessService.configure`), so the hot paths
 * of the person's own agents issue no statement for it.
 */
export class HomeAddressBook {
  readonly #canonicalOrigin: string;
  readonly #personalRemoteAccess: boolean;
  readonly #loopbackPorts: readonly number[];
  readonly #appHostSuffix: string | undefined;
  readonly #accountOrigins: readonly string[];
  readonly #readRoute: () => Promise<string | null>;
  #route: string | null = null;
  #set: ThisHomeAddressSet;

  constructor(options: {
    readonly canonicalOrigin: URL;
    readonly personalRemoteAccess: boolean;
    readonly listenPort: number;
    readonly readRoute: () => Promise<string | null>;
    /** A networked Home's app host suffix: its apps' names are its addresses too. */
    readonly appHostSuffix?: string;
    /** The Account this Home belongs to: its pages stay with the person as the Home's do. */
    readonly accountOrigins?: readonly URL[];
  }) {
    this.#canonicalOrigin = options.canonicalOrigin.origin;
    this.#personalRemoteAccess = options.personalRemoteAccess;
    this.#appHostSuffix = options.appHostSuffix;
    this.#accountOrigins = (options.accountOrigins ?? []).map(({ origin }) => origin);
    const ports = new Set([options.listenPort]);
    if (isLoopbackHostname(options.canonicalOrigin.hostname))
      ports.add(
        Number(options.canonicalOrigin.port) ||
          (options.canonicalOrigin.protocol === "https:" ? 443 : 80),
      );
    this.#loopbackPorts = [...ports];
    this.#readRoute = options.readRoute;
    this.#set = this.#build();
  }

  /** The set as last read. */
  current(): ThisHomeAddressSet {
    return this.#set;
  }

  /**
   * The address a link to this Home names (a task in a channel message): its Opensteer's one
   * stable address while the Home holds a route, so the link outlives a move to another computer;
   * its canonical origin otherwise. It always answers: links are written in the transactions that
   * record how a task ended or what it asks, and none of those may fail for want of an address.
   */
  linkOrigin(): string {
    return this.#route ?? this.#canonicalOrigin;
  }

  /** A question must open now. A managed Home without a route has no usable link. */
  questionOrigin(): string | null {
    return this.#personalRemoteAccess &&
      !this.#route &&
      !isLoopbackHostname(new URL(this.#canonicalOrigin).hostname)
      ? null
      : this.linkOrigin();
  }

  /** The address a client dials now. Throws while a Cloud Computer has none: never record with it. */
  connectionOrigin(): string {
    return homeConnectionOrigins(this.#canonicalOrigin, this.#personalRemoteAccess, this.#route)[0];
  }

  /** Only client routes qualify. App and Account origins in the page protection set do not. */
  browserConnectionOrigin(requestOrigin?: string): string {
    const origins = homeConnectionOrigins(
      this.#canonicalOrigin,
      this.#personalRemoteAccess,
      this.#route,
    );
    if (requestOrigin && origins.includes(requestOrigin)) return requestOrigin;
    // MCP also accepts these HTTP aliases on a Mac's canonical port.
    const local = new URL(this.#canonicalOrigin);
    if (requestOrigin && local.protocol === "http:" && isLoopbackHostname(local.hostname)) {
      for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
        local.hostname = host;
        if (requestOrigin === local.origin) return local.origin;
      }
    }
    return origins.at(-1)!;
  }

  /** Reads the route now and keeps the set it gives: at startup, when nothing else has it. */
  async refresh(): Promise<ThisHomeAddressSet> {
    this.publish(await this.#readRoute());
    return this.#set;
  }

  /**
   * The route a committed change left (null: Remote access off). Returns whether the set changed,
   * so the agents attached under the old one can be made to attach again.
   */
  publish(routeOrigin: string | null): boolean {
    const before = JSON.stringify(this.#set);
    this.#route = routeOrigin;
    this.#set = this.#build();
    return JSON.stringify(this.#set) !== before;
  }

  #build(): ThisHomeAddressSet {
    return thisHomeAddresses({
      canonicalOrigin: this.#canonicalOrigin,
      routeOrigin: this.#route,
      loopbackPorts: this.#loopbackPorts,
      ...(this.#appHostSuffix ? { appHostSuffix: this.#appHostSuffix } : {}),
      accountOrigins: this.#accountOrigins,
    });
  }
}

/** The one function that gives this Home's address set from what the Host knows of itself. */
export function thisHomeAddresses(input: {
  readonly canonicalOrigin: string;
  readonly routeOrigin: string | null | undefined;
  readonly loopbackPorts: readonly number[];
  readonly appHostSuffix?: string;
  readonly accountOrigins?: readonly string[];
}): ThisHomeAddressSet {
  return new ThisHomeAddressSet({
    origins: [input.canonicalOrigin, ...(input.routeOrigin ? [input.routeOrigin] : [])],
    loopbackPorts: input.loopbackPorts,
    ...(input.appHostSuffix ? { appHostSuffix: input.appHostSuffix } : {}),
    ...(input.accountOrigins ? { accountOrigins: input.accountOrigins } : {}),
  });
}
