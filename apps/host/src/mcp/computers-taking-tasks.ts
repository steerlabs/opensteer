import type { EnvironmentId } from "@opensteer/core";
import {
  admittedExecutionComputers,
  effectiveConnectionGrant,
  type OpensteerStore,
  type PersonalEnvironmentRecord,
} from "@opensteer/database";
import { callerLineage, type AgentCaller } from "./agent-caller.js";

/**
 * Which of the person's environments this caller may start a new task on now: what `computer_list`
 * and `opensteer_state` (devices) say of it as `canRunTasks`. The computer is admitted for the
 * caller (`admittedExecutionComputers`: for a connection's lineage, only a computer its grant
 * holds, and only with Tasks), its Run tasks switch is on, and it is there: connected, or asleep
 * and woken by its Home. A new task cannot be created on a computer that is offline.
 */
export async function environmentsTakingTasks(
  database: OpensteerStore["database"],
  caller: AgentCaller,
  environments: readonly PersonalEnvironmentRecord[],
  present: (environment: PersonalEnvironmentRecord) => boolean,
): Promise<ReadonlySet<EnvironmentId>> {
  const lineage = callerLineage(caller);
  // A chat anyone may message holds no computer but the Home's, whatever its row stores.
  const grant = lineage
    ? effectiveConnectionGrant(lineage.grant, caller.agentConnection?.bridgeSenders)
    : null;
  if (grant?.scope === "selected" && !grant.tasks) return new Set();
  const candidates = environments.filter((environment) =>
    environmentOpenForTasks(environment, present),
  );
  const admitted = await admittedExecutionComputers(
    database,
    caller.userId,
    grant,
    candidates.map(({ id }) => id),
  );
  return new Set(candidates.flatMap(({ id }) => (admitted.has(id) ? [id] : [])));
}

/**
 * The computer's own terms, after the caller is admitted there: its Run tasks switch is on and it
 * is there.
 */
export function environmentOpenForTasks<
  Environment extends Pick<PersonalEnvironmentRecord, "agentsOn">,
>(environment: Environment, present: (environment: Environment) => boolean): boolean {
  return environment.agentsOn && present(environment);
}
