import {
  OpensteerError,
  type ComputerFolder,
  type EnvironmentId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";

/**
 * Who owns this personal Opensteer, and its Home: the computer that holds the Agent home folder,
 * and that computer's environment. A task runs on its own environment's computer; the Home's is
 * only where a new task runs when nothing else names one.
 */
export class PersonalExecution {
  readonly options: {
    readonly hostingComputerId: RunnerId;
    readonly ownerId: UserId;
    readonly homeEnvironmentId: EnvironmentId;
    readonly agentHome: ComputerFolder;
    readonly assertOwner: (ownerId: UserId) => Promise<void>;
  };
  constructor(options: PersonalExecution["options"]) {
    this.options = options;
  }

  /** The Home's own environment, for the owner: where a new task runs by default. */
  async homeEnvironmentFor(ownerId: UserId): Promise<EnvironmentId> {
    await this.options.assertOwner(ownerId);
    if (ownerId !== this.options.ownerId)
      throw new OpensteerError({ code: "forbidden", message: "The personal owner is required." });
    return this.options.homeEnvironmentId;
  }
}
