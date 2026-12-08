import { homeMovingRefusal, mainComputerSealed, type MainComputerRow } from "@opensteer/database";
import type { HostApiCommand } from "@opensteer/protocol";
import {
  commandMayNarrow,
  commandRow,
  commandTable,
  type Command,
  type CommandRow,
} from "@opensteer/protocol/command-table";

export interface SealedHomeCommandPorts {
  readonly read: () => Promise<MainComputerRow | undefined>;
  /** Ends the move this Home is sealed for (`MainComputerChange.stopForNarrowing`). */
  readonly stopMove: () => Promise<void>;
}

/** The move's own commands (start, Stop, a backup) answer for themselves. */
function governsTheMove(command: HostApiCommand): boolean {
  if (!Object.hasOwn(commandTable, command.type)) return false;
  const governed = (commandRow(command.type as Command["type"]) as CommandRow).governs(
    command as Command,
  );
  return governed.kind === "home" && governed.id === "main-computer";
}

/**
 * The one rule for the person's changes while this Home is sealed for a move. The other computer
 * adopts the snapshot, so nothing may change here that it would not have: a change is refused
 * before it runs, retryably, except one that only takes authority away or removes something
 * (`commandMayNarrow`). That is never refused: the move ends first (its snapshot is stale), then
 * the change applies, and a new move takes a new snapshot. Reads are not commands and keep working.
 *
 * Every command that passed the rule is counted until it finishes, from before it read the seal:
 * the seal waits for them, so none lands after the snapshot.
 */
export class SealedHomeCommands {
  readonly #ports: SealedHomeCommandPorts;
  #running = 0;

  constructor(ports: SealedHomeCommandPorts) {
    this.#ports = ports;
  }

  /** Commands that passed the rule and have not finished: the seal's drain counts them. */
  running(): number {
    return this.#running;
  }

  /**
   * An agent's command, counted from before the door reads the seal until it finishes. The door
   * itself refuses it while this Home is held (`agentCommandAdmission`); counting it is what makes
   * the seal wait for one admitted a moment earlier.
   */
  async count<T>(apply: () => Promise<T>): Promise<T> {
    this.#running += 1;
    try {
      return await apply();
    } finally {
      this.#running -= 1;
    }
  }

  async run<T>(command: HostApiCommand, apply: () => Promise<T>): Promise<T> {
    this.#running += 1;
    try {
      const row = await this.#ports.read();
      if (mainComputerSealed(row) && !governsTheMove(command)) {
        if (!commandMayNarrow(command as Command)) throw homeMovingRefusal(row);
        await this.#ports.stopMove();
      }
      return await apply();
    } finally {
      this.#running -= 1;
    }
  }
}
