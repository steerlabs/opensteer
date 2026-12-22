import type { ComputerFolder, RunnerId, UserId } from "@opensteer/core";
import { authorizeTarget, type ExecutionAuthority, type OpensteerStore } from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import {
  allocateMachineAliases,
  budgetReachableMachines,
  MachineAccessRunContextSchema,
  machineAccessMaxSerializedBytes,
  runnerCommandMaxSerializedBytes,
  type LiveMachineFacts,
  type MachineAccessRunContext,
  type MachineAccessRunMachine,
} from "@opensteer/protocol";

/**
 * The Run's computer and the other computers it may reach, fixed at dispatch.
 *
 * Three bounds apply and all three are real: at most 32 entries, at most 128
 * KiB of serialized machine list, and — because the list travels inside a Run
 * command that already carries the Thread's history — whatever is left of the
 * command's own size cap. Machines are dropped whole from the end of a stable
 * order (with the Home computer kept first so away Runs drop it last) until all
 * three hold, never truncated, because half a machine's share list would
 * describe access the target does not actually grant. Everything dropped is
 * counted so the agent-facing note can say how many were left off. Live facts
 * (`RunnerRegistry.liveMachineFacts`, memory only) are added to what was kept
 * and left out whole when they would not fit; they never decide what is kept.
 */
export async function computeMachineAccess(options: {
  /** The Home computer's Agent home folder, when known. */
  readonly agentHome?: ComputerFolder;
  /** The Run's own computer, as the Deployment names it. */
  readonly callerMachineName: string;
  readonly callerRunnerId: RunnerId;
  /** The Run's own Runner takes `asleep` (`machineAccessAsleepCapability`). */
  readonly callerTakesAsleep: boolean;
  /** The Run's admitted execution authority; filters reachable shells for connection lineages. */
  readonly execution?: Pick<ExecutionAuthority, "actor" | "agentConnection">;
  readonly requestedBy: UserId;
  readonly runners: Pick<RunnerRegistry, "isRunnerConnected"> &
    Partial<Pick<RunnerRegistry, "liveMachineFacts" | "wakesForWork">>;
  /** The rest of the command this list has to fit inside. */
  readonly serializedCommandBytes: (context: MachineAccessRunContext) => number;
  readonly store: Pick<OpensteerStore, "listReachableMachines">;
}): Promise<MachineAccessRunContext> {
  const { callerMachineName, execution } = options;
  const listed = await options.store.listReachableMachines(
    options.requestedBy,
    options.callerRunnerId,
  );
  const reachable = execution
    ? listed.filter(
        (machine) =>
          authorizeTarget(execution, { kind: "shell", deviceId: machine.deviceId }) !== null,
      )
    : listed;
  const aliases = allocateMachineAliases(reachable);
  const machines: MachineAccessRunMachine[] = reachable.flatMap((machine) => {
    const alias = aliases.get(machine.runnerId);
    if (!alias) return [];
    const isHome =
      machine.deviceKind === "home" ||
      (options.agentHome !== undefined && machine.runnerId === options.agentHome.computerId);
    return [
      {
        ...(isHome && options.agentHome ? { agentHomePath: options.agentHome.path } : {}),
        alias,
        commands: machine.commands,
        forwarding: machine.forwarding,
        fullDiskAccess: machine.fullDiskAccess,
        ...(isHome ? { home: true as const } : {}),
        hostPublicKey: machine.hostPublicKey,
        lastSeenAt: machine.lastSeenAt?.toISOString() ?? null,
        name: machine.name,
        platform: machine.platform,
        runnerId: machine.runnerId,
        shares: machine.shares,
        status: options.runners.isRunnerConnected(machine.runnerId)
          ? "online"
          : options.callerTakesAsleep && options.runners.wakesForWork?.(machine.runnerId)
            ? "asleep"
            : "offline",
      },
    ];
  });
  const callerIsHome =
    options.agentHome !== undefined && options.callerRunnerId !== options.agentHome.computerId
      ? false
      : undefined;
  const callerFields = callerIsHome !== undefined ? { callerIsHome } : {};
  // Which computers are kept is decided without live facts, so a number that moved never
  // changes the routes a Run gets; the facts are added after, and only when they still fit.
  const budgeted = budgetReachableMachines(callerMachineName, machines, callerFields);
  let kept = [...budgeted.machines];
  let omitted = budgeted.omittedMachines;
  let context = runContext(callerMachineName, kept, omitted, callerFields);
  while (
    kept.length > 0 &&
    options.serializedCommandBytes(context) > runnerCommandMaxSerializedBytes
  ) {
    kept.pop();
    omitted += 1;
    context = runContext(callerMachineName, kept, omitted, callerFields);
  }
  const liveFacts = options.runners.liveMachineFacts?.bind(options.runners);
  if (!liveFacts) return context;
  const callerLive = liveFacts(options.callerRunnerId);
  const withLive = runContext(
    callerMachineName,
    kept.map((machine) => {
      const live = liveFacts(machine.runnerId);
      return live ? { ...machine, live } : machine;
    }),
    omitted,
    { ...callerFields, ...(callerLive ? { live: callerLive } : {}) },
  );
  return new TextEncoder().encode(JSON.stringify(withLive)).byteLength <=
    machineAccessMaxSerializedBytes &&
    options.serializedCommandBytes(withLive) <= runnerCommandMaxSerializedBytes
    ? withLive
    : context;
}

function runContext(
  callerMachineName: string,
  machines: readonly MachineAccessRunMachine[],
  omittedMachines: number,
  callerFields: {
    readonly callerIsHome?: boolean;
    readonly live?: LiveMachineFacts;
  },
): MachineAccessRunContext {
  return MachineAccessRunContextSchema.parse({
    ...(callerFields.callerIsHome !== undefined ? { callerIsHome: callerFields.callerIsHome } : {}),
    callerMachineName,
    ...(callerFields.live !== undefined ? { live: callerFields.live } : {}),
    machines: [...machines],
    omittedMachines,
  });
}
