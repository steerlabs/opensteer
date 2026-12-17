import {
  deviceCapabilitiesView,
  menuBarHomes,
  menuBarStatus,
  menuBarWords,
  withDeviceSwitch,
  type HomeRunsOn,
  type MenuBarInput,
  type MenuBarStatus,
  type MenuBarSwitchInput,
} from "@opensteer/client/computers";
import {
  DeviceMachineAccessUpdateCommandSchema,
  type DesktopPersonalDeploymentState,
  type DesktopRunnerStateSchema,
} from "@opensteer/protocol";
import type { z } from "zod";
import { hostApiData } from "../connections/desktop-host-api.js";
import {
  homeReadTimeoutMs,
  readHome,
  readHomeMachines,
  type HomeHost,
  type HomeRead,
} from "./desktop-activity.js";
import type { ShutdownLog } from "./desktop-shutdown.js";

export const switchConflictSentence = menuBarWords("menubar.switch.conflict");

export interface MenuBarHostedHome {
  readonly deploymentId: string;
  readonly name: string;
  readonly state: DesktopPersonalDeploymentState;
  readonly runnerId: string | null;
}

export interface MenuBarDeviceHome {
  readonly deploymentId: string;
  readonly name: string;
  /** What its agents run on: a Cloud Computer or a server never sleeps. */
  readonly kind?: HomeRunsOn;
  readonly runner: z.infer<typeof DesktopRunnerStateSchema>;
  readonly signedOut: boolean;
  readonly runnerId: string | null;
}

export interface DesktopMenuBarServiceOptions {
  readonly hostedHome: () => Promise<MenuBarHostedHome | null>;
  readonly deviceHomes: () => Promise<readonly MenuBarDeviceHome[]>;
  /** The Home the window shows, whose switches for this Mac the popover offers. */
  readonly selected: () => {
    readonly deploymentId: string;
    readonly devicesAvailable: boolean;
  } | null;
  /** Each Home's typed API under that Home's own owner session, selected or not. */
  readonly host: (deploymentId: string) => HomeHost;
  /** What this Mac itself knows is using it; read on every status, never from a Home. */
  readonly local: () => MenuBarInput["local"];
  readonly stop: () => MenuBarInput["stop"];
  readonly openAtLogin: () => Promise<MenuBarInput["openAtLogin"]>;
  /** Notifies desktop main when a Home's keep-awake policy or active work changes. */
  readonly onPowerStateObserved?: (state: {
    readonly keepAwakeWhilePluggedIn: boolean | null;
  }) => void;
  readonly log: ShutdownLog;
}

interface ShownRead extends HomeRead {
  readonly devicesAvailable: boolean;
}

/**
 * What the menu bar shows. The header, Right now and Stop come from what
 * desktop main itself holds, so the popover is right with every Home out of
 * reach and never waits for one. Reads of a Home only add to it, each
 * published as it answers: this Mac's switches in the Home the window shows,
 * the tasks this Mac's own Home is running, shells on this Mac, and each
 * Home's count of questions waiting for the person. It informs the person; quitting and updating read activity
 * for themselves.
 */
export class DesktopMenuBarService {
  readonly #options: DesktopMenuBarServiceOptions;
  readonly #listeners = new Set<() => void>();
  readonly #needsYou = new Map<string, number | null>();
  readonly #liveNeedsYou = new Map<string, number>();
  #hostedHome: MenuBarHostedHome | null = null;
  #deviceHomes: readonly MenuBarDeviceHome[] = [];
  /**
   * The computer each Home's agents run on, as that Home named it when it last answered, so a
   * line says what the app says: "Running on Alex’s Mac mini". A Home reached at its own address
   * keeps its listed name: a Cloud Computer's machine carries a label of its own.
   */
  readonly #computerNames = new Map<string, string>();
  #openAtLogin: MenuBarInput["openAtLogin"] = { on: false, available: false };
  #read: ShownRead | null = null;
  #hostedRead: HomeRead | null = null;
  /** Whether every Home was out of reach when status was last worked out. */
  #unreachable = false;
  #reading: Promise<void> | null = null;
  #readingLogin: Promise<void> | null = null;

  constructor(options: DesktopMenuBarServiceOptions) {
    this.#options = options;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Something desktop main holds changed; the popover and the status item redraw. */
  changed(): void {
    for (const listener of this.#listeners) listener();
  }

  /** The window's own live count for the Home it came from, as it badges the app. */
  noteNeedsYou(deploymentId: string, count: number): void {
    this.#liveNeedsYou.set(deploymentId, (this.#liveNeedsYou.get(deploymentId) ?? 0) + 1);
    if (this.#needsYou.get(deploymentId) === count) return;
    this.#needsYou.set(deploymentId, count);
    this.changed();
  }

  async status(platform: NodeJS.Platform = "darwin"): Promise<MenuBarStatus> {
    const hostedHome = this.#hostedHome;
    const deviceHomes = this.#namedDeviceHomes();
    const homes = new Set([
      ...(hostedHome ? [hostedHome.deploymentId] : []),
      ...deviceHomes.map((home) => home.deploymentId),
    ]);
    const read = this.#read && homes.has(this.#read.deploymentId) ? this.#read : null;
    const hostedRead =
      hostedHome && this.#hostedRead?.deploymentId === hostedHome.deploymentId
        ? this.#hostedRead
        : null;
    const local = this.#options.local();
    const reads = [read, hostedRead].filter((value): value is HomeRead => value !== null);
    const shells = new Map<
      string,
      {
        id: string;
        threadTitle: string;
        callerMachineName: string;
        deploymentId: string;
        threadId: string;
      }
    >();
    for (const value of reads)
      for (const session of value.machine?.access?.activeSessions ?? [])
        shells.set(session.id, {
          id: session.id,
          deploymentId: value.deploymentId,
          threadId: session.threadId,
          threadTitle: session.threadTitle,
          callerMachineName: session.callerMachineName,
        });
    const status = menuBarStatus({
      platform,
      hostedHome: hostedHome && {
        deploymentId: hostedHome.deploymentId,
        name: hostedHome.name,
        state: hostedHome.state,
      },
      deviceHomes,
      stop: this.#options.stop(),
      thisMac: read
        ? {
            deploymentId: read.deploymentId,
            machine: read.machine,
            devicesAvailable: read.devicesAvailable,
          }
        : null,
      needsYou: new Map(this.#needsYou),
      local,
      homeWork: reads.length
        ? {
            tasks: hostedRead?.tasks ?? [],
            shells: [...shells.values()],
          }
        : null,
      openAtLogin: this.#openAtLogin,
    });
    this.#unreachable = status.icon.unreachable;
    return status;
  }

  /**
   * The status item's glyph from what main already holds, without reading a
   * Home or anything that could wait: the person's Stop as it is now, the
   * counts of questions waiting last heard, and reachability as last worked out.
   */
  icon(): MenuBarStatus["icon"] {
    return {
      attention: [...this.#needsYou.values()].some((count) => count === null || count > 0),
      unreachable: this.#unreachable,
      stopped: this.#options.stop().phase !== "running",
    };
  }

  /** Reads the Homes again; a caller joins a read already under way. */
  refresh(): Promise<void> {
    if (!this.#readingLogin)
      this.#readingLogin = this.#options
        .openAtLogin()
        .then((value) => {
          this.#openAtLogin = value;
          this.changed();
        })
        .catch(() => undefined)
        .finally(() => {
          this.#readingLogin = null;
        });
    this.#reading ??= this.#refresh().finally(() => {
      this.#reading = null;
    });
    return this.#reading;
  }

  /** A read that starts after everything before it settled: what a write must show. */
  async #refreshAfter(): Promise<void> {
    await this.#reading?.catch(() => undefined);
    await this.refresh();
  }

  /**
   * Writes one switch of the Device the person saw, against the revision they
   * saw. A change made elsewhere since then, or a different Device now in its
   * place, is refused, never applied on top of it.
   */
  async setSwitch(input: MenuBarSwitchInput): Promise<void> {
    const read = this.#read;
    const machine = read?.deploymentId === input.deploymentId ? read.machine : null;
    const access = machine?.access;
    // The one switch the menu bar offers: "Let agents use this Mac", never on the main computer.
    const use = machine ? deviceCapabilitiesView(machine).use : null;
    if (!machine || !access || input.capability !== "use" || use === null) {
      await this.#refreshAfter();
      throw new Error(menuBarWords("menubar.switch.unavailable"));
    }
    if (machine.id !== input.machineId || access.revision !== input.revision) {
      await this.#refreshAfter();
      throw new Error(switchConflictSentence);
    }
    let conflict: boolean;
    try {
      const result = hostApiData(
        await this.#options.host(input.deploymentId)["commands.dispatch"](
          DeviceMachineAccessUpdateCommandSchema.parse({
            type: "machine.access.update",
            deviceId: input.machineId,
            policy: withDeviceSwitch(access.policy, input.capability, input.on),
            expectedRevision: input.revision,
            idempotencyKey: crypto.randomUUID(),
          }),
          { signal: AbortSignal.timeout(homeReadTimeoutMs) },
        ),
      );
      conflict = result.type === "machine.access.update" && result.outcome === "conflict";
    } finally {
      await this.#refreshAfter();
    }
    if (conflict) throw new Error(switchConflictSentence);
  }

  /** Every Home is read at once, and each result shows as soon as it arrives. */
  async #refresh(): Promise<void> {
    const [hostedHome, deviceHomes] = await Promise.all([
      this.#options.hostedHome(),
      this.#options.deviceHomes(),
    ]);
    this.#hostedHome = hostedHome;
    this.#deviceHomes = deviceHomes;
    this.#syncUnreachable();
    this.changed();
    const homes = new Set([
      ...(hostedHome ? [hostedHome.deploymentId] : []),
      ...deviceHomes.map((home) => home.deploymentId),
    ]);
    for (const departure of this.#needsYou.keys())
      if (!homes.has(departure)) {
        this.#needsYou.delete(departure);
        this.#liveNeedsYou.delete(departure);
      }
    const published = <T>(work: Promise<T>) =>
      work.finally(() => {
        this.#syncUnreachable();
        this.#emitPowerState();
        this.changed();
      });
    const selected = this.#options.selected();
    const sharedHostedMachines =
      hostedHome && selected && hostedHome.deploymentId === selected.deploymentId
        ? readHomeMachines(this.#options.host(hostedHome.deploymentId))
        : undefined;
    await Promise.allSettled([
      published(this.#readShown(hostedHome, deviceHomes, selected, sharedHostedMachines)),
      published(this.#readHosted(hostedHome, sharedHostedMachines)),
      ...[...homes].map((deploymentId) => published(this.#readNeedsYou(deploymentId))),
    ]);
  }

  #emitPowerState(): void {
    const reads = [this.#hostedRead, this.#read].filter(
      (entry): entry is HomeRead => entry !== null,
    );
    const keepAwakePolicies = reads
      .map((entry) => entry.machine?.access?.policy.keepAwakeWhilePluggedIn)
      .filter((value): value is boolean => value !== undefined);
    if (keepAwakePolicies.length === 0) return;
    this.#options.onPowerStateObserved?.({
      keepAwakeWhilePluggedIn: keepAwakePolicies.some(Boolean),
    });
  }

  #syncUnreachable(): void {
    const hostedHome = this.#hostedHome;
    const homes = menuBarHomes({
      hostedHome: hostedHome && {
        deploymentId: hostedHome.deploymentId,
        name: hostedHome.name,
        state: hostedHome.state,
      },
      deviceHomes: this.#namedDeviceHomes(),
      stop: this.#options.stop(),
      thisMac: null,
      needsYou: new Map(this.#needsYou),
      local: this.#options.local(),
      homeWork: null,
      openAtLogin: this.#openAtLogin,
    });
    this.#unreachable = homes.length > 0 && homes.every((home) => !home.reachable);
  }

  #namedDeviceHomes(): MenuBarInput["deviceHomes"] {
    return this.#deviceHomes.map((home) => ({
      ...home,
      // Only a person's computer is named by the computer; anything else by the Opensteer.
      computer:
        (home.kind ?? "computer") === "computer"
          ? (this.#computerNames.get(home.deploymentId) ?? null)
          : null,
    }));
  }

  async #readNeedsYou(deploymentId: string): Promise<void> {
    const revision = this.#liveNeedsYou.get(deploymentId);
    let count: number | null;
    try {
      const attention = hostApiData(
        await this.#options
          .host(deploymentId)
          ["attention.get"]({}, { signal: AbortSignal.timeout(homeReadTimeoutMs) }),
      );
      count = attention.needsYou;
      if (attention.homeName) this.#computerNames.set(deploymentId, attention.homeName);
    } catch {
      count = null;
    }
    if (this.#liveNeedsYou.get(deploymentId) === revision) this.#needsYou.set(deploymentId, count);
  }

  /** This Mac's own Home: the tasks running here, whichever Home the window shows. */
  async #readHosted(
    hostedHome: MenuBarHostedHome | null,
    machines?: ReturnType<typeof readHomeMachines>,
  ): Promise<void> {
    if (!hostedHome) {
      this.#hostedRead = null;
      return;
    }
    try {
      this.#hostedRead = await readHome(this.#options.host(hostedHome.deploymentId), {
        deploymentId: hostedHome.deploymentId,
        runnerId: hostedHome.runnerId,
        hosted: true,
        ...(machines ? { machines } : {}),
      });
    } catch {
      this.#options.log("desktop.menu-bar.host-read-failed", {});
      this.#hostedRead = null;
    }
  }

  async #readShown(
    hostedHome: MenuBarHostedHome | null,
    deviceHomes: readonly MenuBarDeviceHome[],
    selected: ReturnType<DesktopMenuBarServiceOptions["selected"]>,
    sharedHostedMachines?: ReturnType<typeof readHomeMachines>,
  ): Promise<void> {
    const hosted = hostedHome?.deploymentId === selected?.deploymentId ? hostedHome : null;
    const device = deviceHomes.find((home) => home.deploymentId === selected?.deploymentId);
    if (!selected || (!hosted && !device)) {
      this.#read = null;
      return;
    }
    try {
      const read = await readHome(this.#options.host(selected.deploymentId), {
        deploymentId: selected.deploymentId,
        runnerId: hosted ? hosted.runnerId : (device?.runnerId ?? null),
        hosted: false,
        ...(hosted && sharedHostedMachines ? { machines: sharedHostedMachines } : {}),
      });
      this.#read = { ...read, devicesAvailable: selected.devicesAvailable };
    } catch {
      this.#options.log("desktop.menu-bar.host-read-failed", {});
      this.#read = null;
    }
  }
}
