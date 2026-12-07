import type { PersonalDeploymentSupervisor } from "../supervisor/personal-deployment-supervisor.js";

/** This Mac's own Opensteer while it is another account's: what Erase removes, and for whom. */
export interface EraseTarget {
  readonly deploymentId: string;
  /** Who is signed in here. */
  readonly account: { readonly issuer: string; readonly subject: string };
  /** Whose Opensteer it is, when this Mac knows. */
  readonly owner: { readonly issuer: string; readonly subject: string } | null;
}

const sameTarget = (a: EraseTarget | null, b: EraseTarget | null): boolean =>
  a !== null &&
  b !== null &&
  a.deploymentId === b.deploymentId &&
  a.account.issuer === b.account.issuer &&
  a.account.subject === b.account.subject &&
  a.owner?.issuer === b.owner?.issuer &&
  a.owner?.subject === b.owner?.subject;

export function desktopPersonalDataReset(options: {
  readonly personal: Pick<
    PersonalDeploymentSupervisor,
    "dropErasePlan" | "oldData" | "planErase" | "startFresh"
  >;
  /** What Erase would remove right now, or null when this Mac holds no other account's. */
  readonly eraseTarget?: () => EraseTarget | null;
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
  /** Set once Erase was planned: Start fresh then erases this Opensteer, for these accounts. */
  let erasing: EraseTarget | null = null;
  const cancelErase = () => {
    if (pending || !erasing) return;
    erasing = null;
    options.personal.dropErasePlan();
  };
  return {
    oldData: () =>
      options.personal.oldData
        ? { ...options.personal.oldData, entries: [...options.personal.oldData.entries] }
        : null,
    /** Erasing a healthy Opensteer is the same Start fresh, once it is planned. */
    async prepareErase() {
      if (pending) throw new Error("Opensteer is already starting fresh.");
      const target = options.eraseTarget?.() ?? null;
      if (!target) throw new Error("This Mac holds no other account’s Opensteer.");
      const plan = await options.personal.planErase();
      erasing = target;
      if (
        plan.deploymentId !== target.deploymentId ||
        !sameTarget(target, options.eraseTarget!())
      ) {
        cancelErase();
        throw new Error("This Mac’s Opensteer changed. Nothing was erased.");
      }
      return { ...plan, entries: [...plan.entries] };
    },
    /** The person closed Erase: the plan goes, so Start fresh can't carry it out later. */
    cancelErase,
    /** Who is signed in, or whose Opensteer this is, may have changed: a stale plan goes. */
    identityChanged() {
      if (erasing && !sameTarget(erasing, options.eraseTarget?.() ?? null)) cancelErase();
    },
    async startFresh(): Promise<void | "cancelled"> {
      if (pending) return pending;
      const plan = options.personal.oldData;
      if (!plan) throw new Error("No old Personal database is awaiting reset.");
      // Nothing is moved until the person at this Mac confirmed it; cancelling changes nothing.
      if (erasing && options.confirmErase && (await options.confirmErase()) === "cancelled")
        return "cancelled";
      if (pending) return pending;
      // Checked again just before anything moves: the same Opensteer, still another account's,
      // with the same person signed in as when Erase was planned.
      if (
        erasing &&
        (!sameTarget(erasing, options.eraseTarget?.() ?? null) ||
          options.personal.oldData?.deploymentId !== erasing.deploymentId)
      ) {
        cancelErase();
        throw new Error("This Mac’s Opensteer changed. Nothing was erased.");
      }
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
