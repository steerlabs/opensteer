import { accessList } from "../access/copy.js";
import { mainComputerWords } from "../computers/main-computer.js";
import type { HostSnapshot } from "./client.js";
import { machineSelfRunnerId } from "./device-projection.js";
import { threadPlacementOptions } from "./thread-placement.js";

/**
 * "Claude Code isn't signed in on Studio. Tasks that use it wait until you sign in there.": the AI
 * that tasks use where the agents run now, and that the other computer isn't signed in to, for a
 * sign-in stays where it was made. `machineId` is null for a Cloud Computer that waits. Said only
 * where it is certain, and null otherwise: with tasks off a computer doesn't say what it is signed
 * in to, and a Cloud Computer that Opensteer once left still has its own.
 */
export function signInsAfterSwitch(
  snapshot: Pick<
    HostSnapshot,
    "activeTasks" | "environments" | "harnesses" | "machines" | "tasks" | "threads"
  >,
  machineId: string | null,
): string | null {
  const { environments, harnesses, machines, threads } = snapshot;
  const machine = machines.find(({ id }) => id === machineId);
  const runnerId = machine && machineSelfRunnerId(machine);
  const there = environments.find((one) => runnerId && one.runnerId === runnerId);
  if (machineId ? !there?.can.executeTasks : machines.some(({ leftBehind }) => leftBehind))
    return null;
  const accounts = threadPlacementOptions(environments, harnesses);
  // Of the tasks a list shows, `threads` has only those that were opened here. A done one waits
  // for nothing.
  const listed = [...snapshot.activeTasks, ...(snapshot.tasks?.entries ?? [])];
  const used = new Set(
    [...threads, ...listed.map(({ thread }) => thread)].flatMap(
      ({ doneAt, harnessInstanceId, status }) =>
        status === "archived" || doneAt ? [] : [harnessInstanceId],
    ),
  );
  const missing = accounts.filter(
    ({ available, driverKind, environmentKind, harnessInstanceId }) =>
      environmentKind === "main" &&
      available &&
      used.has(harnessInstanceId) &&
      (!there ||
        (there.harnessDrivers.some(
          (driver) => driver.driverKind === driverKind && driver.readiness !== "unavailable",
        ) &&
          accounts.every(
            (other) =>
              other.environmentId !== there.id ||
              other.driverKind !== driverKind ||
              other.availability === "authentication-required",
          ))),
  );
  const engines = [...new Set(missing.map(({ engineName }) => engineName))];
  if (engines.length === 0) return null;
  return mainComputerWords(engines.length > 1 ? "switch.waitForSignIns" : "switch.waitsForSignIn", {
    computer: machine?.name ?? mainComputerWords("target.cloud"),
    engines: accessList(engines),
  });
}
