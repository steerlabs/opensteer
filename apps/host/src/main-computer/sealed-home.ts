import { homeMovingRefusal, mainComputerSealed, type MainComputerRow } from "@opensteer/database";
import type { HostApiCommand } from "@opensteer/protocol";
import {
  commandMayNarrow,
  commandRow,
  commandTable,
  type Command,
  type CommandRow,
} from "@opensteer/protocol/command-table";
import {
  observeDeviceRemoval,
  type DeviceRemovalNotice,
} from "../administration/device-removal.js";

export interface SealedHomePorts {
  readonly read: () => Promise<MainComputerRow | undefined>;
  /**
   * Ends the move this Home is sealed for (`MainComputerChange.stopForNarrowing`), resolving only
   * once the Account confirmed it: it throws when the move already completed (Opensteer moved) or
   * when the Account could not say, and nothing that waited for it may then apply.
   */
  readonly stopMove: () => Promise<DeviceRemovalNotice | void>;
}

/**
 * What a way into this Home does while it is sealed for a move, said where the way is registered
 * (`sealed-edge.ts` for HTTP routes, `hostApiWhileSealed` for RPC methods). A way that says
 * nothing is `refused`.
 *
 * - `reads`: changes nothing the other computer would need (a read, health, signing in, the
 *   move's own traffic, a Runner's evidence the drain waits for), or is a lane whose every send
 *   asks `admit` itself. Never counted.
 * - `own-rule`: its handler applies a finer rule of its own (the command door; the agents' tools,
 *   whose admission refuses while the Home is held). Counted when admitted before the seal.
 * - `narrows`: only takes authority away or removes something. Counted and let through to its
 *   handler, which, once it has authenticated the caller and checked the change, calls
 *   `beforeNarrowing` (while sealed the move stops first, confirmed by the Account) and applies.
 * - `refused`: refused while sealed, before its handler runs, retryably; `as: "oauth"` answers in
 *   the shape an OAuth client retries, `as: "service"` with the 503 an outside service retries.
 */
export type WhileSealed =
  | { readonly kind: "reads" | "own-rule" | "narrows"; readonly why: string }
  | { readonly kind: "refused"; readonly why?: string; readonly as?: "oauth" | "service" };

/** One change under way: what it is, never whose or with what, and since when. */
interface Holder {
  readonly what: string;
  readonly since: Date;
}

/** The move's own commands (start, Stop) answer for themselves. */
function governsTheMove(command: HostApiCommand): boolean {
  if (!Object.hasOwn(commandTable, command.type)) return false;
  const governed = (commandRow(command.type as Command["type"]) as CommandRow).governs(
    command as Command,
  );
  return governed.kind === "home" && governed.id === "main-computer";
}

/**
 * The one rule for changes while this Home is sealed for a move. The other computer adopts the
 * snapshot, so nothing may change here that it would not have: a change is refused before it
 * runs, retryably, except one that only takes authority away or removes something. That is never
 * refused: the move ends first, on the Account's word (its snapshot is stale), then the change
 * applies, and a new move takes a new snapshot. Reads keep working.
 *
 * One counter: every change admitted is counted from before it read the seal until it finished
 * (an HTTP request until its handler settled and its response ended, a live lane's send until it
 * is handed off). The
 * seal's drain waits for the count to reach zero, so none lands after the snapshot.
 *
 * Whether this Home is sealed is held here, in memory, from the seal mark itself (`fence`): it is
 * set right after the mark commits and before the drain, cleared after the unseal commits, and
 * read from the row at boot (`load`). A change that read it unsealed was already counted, so the
 * drain waits for it.
 */
export class SealedHome {
  readonly #ports: SealedHomePorts;
  readonly #running = new Set<Holder>();
  #sealed = false;

  constructor(ports: SealedHomePorts) {
    this.#ports = ports;
  }

  /** At boot: a Home that restarted while sealed is still sealed. */
  async load(): Promise<void> {
    this.#sealed = mainComputerSealed(await this.#ports.read());
  }

  /** The seal's mark committed (true) or was lifted (false). */
  fence(sealed: boolean): void {
    this.#sealed = sealed;
  }

  sealed(): boolean {
    return this.#sealed;
  }

  /** Changes admitted and not finished: the seal's drain waits for them. */
  running(): number {
    return this.#running.size;
  }

  /** What is counted now, the oldest first: a seal that cannot finish names it in the log. */
  holders(): readonly string[] {
    return [...this.#running].map(({ what, since }) => `${what} since ${since.toISOString()}`);
  }

  /** Counts one change from now until the returned release, which may be called more than once. */
  enter(what: string): () => void {
    const holder: Holder = { what, since: new Date() };
    this.#running.add(holder);
    return () => void this.#running.delete(holder);
  }

  /**
   * A change that starts inside the Home rather than at its HTTP edge (a live lane's send, a poll
   * finishing an outside exchange): counted until it is handed off or kept, or undefined while
   * sealed, when it must not go ahead.
   */
  admit(what: string): (() => void) | undefined {
    return this.#sealed ? undefined : this.enter(what);
  }

  /** The refusal a change gets while sealed: retryable, naming where Opensteer is moving. */
  async refusal(): Promise<Error> {
    return homeMovingRefusal(await this.#ports.read());
  }

  /** Ends the move, on the Account's word, so a change that only narrows may apply. */
  stopMove(): Promise<DeviceRemovalNotice | void> {
    return this.#ports.stopMove();
  }

  /**
   * A change that only narrows, called by its handler once it has authenticated the caller and
   * checked the change, right before it applies: while sealed the move ends first, on the
   * Account's word, and this throws when it could not (nothing may then apply). Never called
   * before the caller is known, so a request that fails authentication never stops a move.
   */
  async beforeNarrowing(): Promise<DeviceRemovalNotice | void> {
    return this.#sealed ? this.stopMove() : undefined;
  }

  /** The stop comes first. Only the committed removal knows which device left. */
  async removingDevice<T>(apply: () => Promise<T>): Promise<T> {
    const notice = await this.beforeNarrowing();
    return notice ? observeDeviceRemoval(notice, apply) : apply();
  }

  /** Counted from before the seal is read until `apply` settles. */
  async count<T>(what: string, apply: () => Promise<T>): Promise<T> {
    const release = this.enter(what);
    try {
      return await apply();
    } finally {
      release();
    }
  }

  /** The person's command at the command door: the rule above, by the command table. */
  async run<T>(command: HostApiCommand, apply: () => Promise<T>): Promise<T> {
    return this.count(command.type, async () => {
      if (this.#sealed && !governsTheMove(command)) {
        if (!commandMayNarrow(command as Command)) throw await this.refusal();
        if (command.type === "machine.revoke" || command.type === "session.revoke")
          return this.removingDevice(apply);
        await this.beforeNarrowing();
      }
      return apply();
    });
  }
}
