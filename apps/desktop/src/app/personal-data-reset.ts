import type { PersonalDeploymentSupervisor } from "../supervisor/personal-deployment-supervisor.js";

export function desktopPersonalDataReset(options: {
  readonly personal: Pick<PersonalDeploymentSupervisor, "oldData" | "planErase" | "startFresh">;
  readonly quiesce: () => Promise<void>;
  readonly clearSession: (deploymentId: string) => Promise<void>;
  readonly restart: () => void;
  /**
   * The person at this Mac, before another account's Opensteer is erased: Touch ID. A Mac that
   * cannot prompt erases as before (docs/known-limits.md).
   */
  readonly confirmErase?: () => Promise<"confirmed" | "cancelled" | "unavailable">;
}) {
  let pending: Promise<void> | null = null;
  /** Set once Erase was planned: Start fresh then erases another account's Opensteer. */
  let erasing = false;
  return {
    oldData: () =>
      options.personal.oldData
        ? { ...options.personal.oldData, entries: [...options.personal.oldData.entries] }
        : null,
    /** Erasing a healthy Opensteer is the same Start fresh, once it is planned. */
    async prepareErase() {
      if (pending) throw new Error("Opensteer is already starting fresh.");
      const plan = await options.personal.planErase();
      erasing = true;
      return { ...plan, entries: [...plan.entries] };
    },
    async startFresh(): Promise<void | "cancelled"> {
      if (pending) return pending;
      const plan = options.personal.oldData;
      if (!plan) throw new Error("No old Personal database is awaiting reset.");
      // Nothing is moved until the person at this Mac confirmed it; cancelling changes nothing.
      if (erasing && options.confirmErase && (await options.confirmErase()) === "cancelled")
        return "cancelled";
      if (pending) return pending;
      const operation = (async () => {
        await options.quiesce();
        await options.personal.startFresh({ restart: false });
        await options.clearSession(plan.deploymentId);
        options.restart();
      })();
      pending = operation;
      void operation.catch(() => {
        if (pending === operation) pending = null;
      });
      return operation;
    },
  };
}
