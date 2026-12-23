import type { MachineSummary } from "@opensteer/protocol";
import { orderDevices } from "../computers/computers.js";
import { deviceNoun } from "../computers/devices.js";
import { backgroundModelsNote } from "./automatic-models.js";
import type { EnvironmentSummary } from "./client.js";
import {
  canStartTaskOnComputer,
  configuredForTasks,
  environmentPresence,
  environmentMachine,
  toExecutionComputer,
} from "./execution-computers.js";

/** One computer whose AI accounts Settings can show. */
export interface AiComputer {
  readonly environment: EnvironmentSummary;
  /** The computer this window is on. */
  readonly here: boolean;
  readonly id: string;
  /** Its row in the menu: "Mac mini (Main)", "Studio · Asleep". */
  readonly label: string;
  readonly main: boolean;
  /** Its own name on every device, never "This Mac". */
  readonly name: string;
  /** "Main", "This Mac", or null for any other. */
  readonly role: string | null;
  /** Why it can't take a task now, in a word or two; null while it can. */
  readonly trouble: string | null;
}

/** Which computer Settings → AI shows, and what each part of the page says about it. */
export interface AiComputers {
  /** Under the AI accounts heading: whose accounts these are and how that computer is. */
  readonly accountsDetail: string | null;
  readonly backgroundNote: string;
  /** The main computer, then the one you are at, then the rest by name. */
  readonly options: readonly AiComputer[];
  readonly selected: AiComputer | null;
  /** Beside Model servers, which is far enough down the page to lose track. */
  readonly serversDetail: string | null;
  /** One press between the computer you are at and the main computer. */
  readonly shortcut: { readonly id: string; readonly label: string } | null;
}

/**
 * The computers Settings → AI offers and the one it shows. Accounts matter where tasks run, so
 * these are the computers that run tasks, plus one asked for by name, which a link from the
 * composer still has to reach after its tasks were turned off.
 *
 * The Home sends computers in no meaningful order, so nothing here reads the first one: the page
 * opens on the main computer until the person asks for another.
 */
export function aiComputers(input: {
  readonly environments: readonly EnvironmentSummary[];
  /** The device this window is on, by its own id or its Runner's; null where that is unknown. */
  readonly hereId: string | null;
  readonly machines: readonly MachineSummary[];
  readonly now?: Date;
  /** The computer the person picked, or the one a link named. */
  readonly requestedEnvironmentId: string | null;
}): AiComputers {
  const now = input.now ?? new Date();
  const all = input.environments.map((environment) => {
    const machine = environmentMachine(environment, input.machines);
    const computer = toExecutionComputer(environment, machine, null, now);
    const main = computer.home;
    const here =
      input.hereId !== null &&
      (environment.runnerId === input.hereId || machine?.id === input.hereId);
    const noun = machine ? deviceNoun(machine) : "computer";
    // Signing in and changing an engine need the computer itself, so one asleep is not ready here.
    const ready = computer.online && canStartTaskOnComputer(computer);
    const role = main ? "Main" : here ? `This ${noun}` : null;
    const title = role ? `${computer.name} (${role})` : computer.name;
    const trouble = ready
      ? null
      : menuStatus(computer, environmentPresence(environment, machine, false));
    return {
      environment,
      here,
      id: environment.id,
      label: trouble === null ? title : `${title} · ${trouble}`,
      main,
      name: computer.name,
      noun,
      ready,
      role,
      runsTasks: configuredForTasks(environment, machine),
      // The composer's detail names the main computer's role, which the page says itself.
      status: main && ready ? environmentPresence(environment, machine, true) : computer.detail,
      title,
      trouble,
    };
  });
  const running = all.filter(({ runsTasks }) => runsTasks);
  const offered =
    running.length === 0
      ? all
      : all.filter(({ id, runsTasks }) => runsTasks || id === input.requestedEnvironmentId);
  const hereFirst = orderDevices(offered, offered.find(({ here }) => here)?.id ?? null);
  const main = hereFirst.find((computer) => computer.main) ?? null;
  const options = main ? [main, ...hereFirst.filter((computer) => computer !== main)] : hereFirst;
  const selected =
    options.find(({ id }) => id === input.requestedEnvironmentId) ?? options[0] ?? null;
  if (selected === null)
    return {
      accountsDetail: null,
      backgroundNote: backgroundModelsNote(),
      options,
      selected,
      serversDetail: null,
      shortcut: null,
    };

  const several = options.length > 1;
  // A computer that runs no tasks shows another's accounts, which has to be said even with
  // nothing to choose.
  const elsewhere = input.hereId !== null && !selected.here;
  const named = several || elsewhere;
  const degraded = selected.ready ? null : selected.status;
  const parts = several
    ? [selected.main ? "Main computer" : selected.role, selected.status]
    : [elsewhere ? `On ${selected.title}` : null, degraded];
  // Only a computer that runs tasks has accounts of its own worth a shortcut.
  const companion = options.find(({ here, main, runsTasks }) => here && !main && runsTasks);
  return {
    accountsDetail: parts.filter((part) => part !== null).join(" · ") || null,
    backgroundNote: backgroundModelsNote(named && main ? main.title : null),
    options,
    selected,
    serversDetail: named ? `On ${selected.name}` : null,
    shortcut: !companion
      ? null
      : companion !== selected
        ? { id: companion.id, label: `Switch to this ${companion.noun}` }
        : main
          ? { id: main.id, label: "Back to Main" }
          : null,
  };
}

/** A computer's state in a word or two for a menu; the page says it in full. */
function menuStatus(computer: ReturnType<typeof toExecutionComputer>, away: string): string {
  if (computer.agentsStopped) return "Stopped";
  if (!computer.online) return away;
  return computer.detail;
}
