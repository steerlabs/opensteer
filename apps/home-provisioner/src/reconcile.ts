import { randomUUID } from "node:crypto";
import {
  BootstrapScrubFailure,
  ObservationFailed,
  observed,
  ProviderOutcomeUnknown,
  ProviderPlacementError,
  ProviderRateLimited,
  ProviderWriteRejected,
  RemoteRequestError,
} from "./http.js";
import { refused } from "@opensteer/core";
import {
  cloudComputerReadinessDeadline,
  type CloudComputerCheck,
  type CloudComputerDesired,
  type CloudComputerId,
  type CloudComputerReport,
  type CloudComputerProviderWrite,
} from "@opensteer/control-plane-protocol";
import { accountRefused, type AccountApi } from "./account.js";
import { renderUserData } from "./boot.js";
import type { DiscoverHome } from "./discovery.js";
import type { DnsProvider, VmProvider, VmServer, VmServerId } from "./provider.js";

type Failure = NonNullable<CloudComputerReport["lastError"]>;
class Superseded extends Error {}
/**
 * A step done once a pass for every computer (the firewall) failed: the stack's problem, never
 * evidence about one computer. It is logged once a pass; only the two steps that need the
 * firewall (creating a machine, attaching the rule to one) stop for it, and nothing else does.
 */
class SharedStepFailed extends Error {
  constructor(cause: unknown) {
    super("A step shared by every Cloud Computer failed", { cause });
  }
}

interface ReconcilerOptions {
  readonly account: AccountApi;
  readonly provider: VmProvider;
  readonly dns: DnsProvider;
  readonly discover: DiscoverHome;
  readonly accountOrigin: URL;
  readonly image: string | number;
  readonly defaultRegion: string;
  readonly defaultServerType: string;
  readonly readinessTimeoutMs: number;
  readonly concurrency: number;
  readonly orphanGraceMs?: number;
  readonly onError?: (error: unknown) => void;
  readonly now?: () => number;
}

export class Reconciler {
  readonly #options: ReconcilerOptions;
  readonly #reports = new Map<CloudComputerId, string>();
  readonly #appHostSuffixMismatches = new Map<CloudComputerId, string>();
  readonly #orphanSeen = new Map<string, number>();
  readonly #now: () => number;
  #nextSweep = 0;

  constructor(options: ReconcilerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async pass(shutdown: AbortSignal): Promise<void> {
    const { account, provider, concurrency } = this.#options;
    const abort = new AbortController();
    const signal = AbortSignal.any([shutdown, abort.signal]);
    await account.acquire(signal);
    await provider.beginPass?.(signal);
    const desired = await account.desired(signal);
    const ids = new Set(desired.map(({ id }) => id));
    for (const id of this.#reports.keys()) if (!ids.has(id)) this.#reports.delete(id);
    for (const id of this.#appHostSuffixMismatches.keys())
      if (!ids.has(id)) this.#appHostSuffixMismatches.delete(id);

    let firewall: Promise<number> | undefined;
    let failed = false;
    const queue = desired.values();
    await Promise.all(
      Array.from({ length: Math.min(concurrency, desired.length) }, async () => {
        while (!signal.aborted) {
          const next = queue.next();
          if (next.done) return;
          try {
            const computer = next.value;
            const report = await this.#apply(
              computer,
              (operationSignal, check) =>
                (firewall ??= provider.ensureFirewall(operationSignal, check).catch((error) => {
                  // A lost lease, a refused Account and a rate limit keep their own meaning.
                  if (
                    error instanceof Superseded ||
                    accountRefused(error) ||
                    rateLimited(error) !== undefined
                  )
                    throw error;
                  // Once a pass, for the operator (the tick then sends no heartbeat): the
                  // failing-pass digest names the cause.
                  this.#options.onError?.(error);
                  throw new SharedStepFailed(error);
                })),
              signal,
            );
            // Nothing new to say of it this pass: a read failed and the last report stands.
            if (!report) continue;
            // The judged attempt is in the key: the next deadline is sent though it reads alike.
            const key = JSON.stringify(report);
            if (this.#reports.get(computer.id) === key) continue;
            this.#reports.delete(computer.id);
            if (await account.report(report, signal)) this.#reports.set(computer.id, key);
          } catch (error) {
            if (error instanceof Superseded) continue;
            if (error instanceof ProviderRateLimited) {
              // Later, not failed: end the pass without reporting the computers it did not reach.
              abort.abort(error);
              return;
            }
            if (accountRefused(error)) abort.abort(error);
            this.#options.onError?.(error);
            failed = true;
          }
        }
      }),
    );
    signal.throwIfAborted();
    if (this.#now() >= this.#nextSweep) {
      await this.#sweep(desired, signal);
      this.#nextSweep = this.#now() + 60_000;
    }
    if (failed)
      throw refused("internal", "Could not report one or more Cloud Computers to Account");
  }

  async #check(id: CloudComputerId, check: CloudComputerCheck, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!(await this.#options.account.check(id, check, signal))) throw new Superseded();
    signal.throwIfAborted();
  }

  async #sweep(desired: readonly CloudComputerDesired[], signal: AbortSignal) {
    const desiredById = new Map(desired.map((computer) => [computer.id, computer]));
    const { provider, dns, orphanGraceMs = 5 * 60_000 } = this.#options;
    // Disks and snapshots are only cleaned up here, after everything else: a listing of them that
    // fails is reported and skips that part alone.
    const survey = async <T>(list: Promise<readonly T[]> | undefined) => {
      try {
        return (await list) ?? [];
      } catch (error) {
        if (accountRefused(error)) throw error;
        const limited = rateLimited(error);
        if (limited) throw limited;
        this.#options.onError?.(error);
        return [];
      }
    };
    const [servers, records, addresses, disks, snapshots] = await Promise.all([
      provider.listManaged(signal),
      dns.listManaged(signal),
      provider.listManagedAddresses?.(signal) ?? [],
      survey(provider.listManagedDisks?.(signal)),
      survey(provider.listManagedSnapshots?.(signal)),
    ]);
    const present = new Set<string>();
    const cleanAfterGrace = async (
      key: string,
      id: CloudComputerId,
      checkOp: CloudComputerCheck,
      action: (signal: AbortSignal, check: () => Promise<void>) => Promise<void>,
    ): Promise<boolean> => {
      present.add(key);
      const now = this.#now();
      if (!this.#orphanSeen.has(key)) this.#orphanSeen.set(key, now);
      if (now - this.#orphanSeen.get(key)! < orphanGraceMs) return false;
      const job = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      const check = () => this.#check(id, checkOp, job);
      try {
        await check();
        await action(job, check);
        return true;
      } catch (error) {
        if (accountRefused(error)) throw error;
        const limited = rateLimited(error);
        if (limited) throw limited;
        if (!(error instanceof Superseded)) this.#options.onError?.(error);
        return false;
      }
    };
    const clean = async (
      key: string,
      id: CloudComputerId,
      action: (signal: AbortSignal) => Promise<void>,
    ): Promise<boolean> => {
      if (desiredById.has(id)) return true;
      return cleanAfterGrace(key, id, { operation: "orphan" }, (job) => action(job));
    };
    // Never delete an orphan VM (releasing ephemeral IPv6) or release an orphan address while any
    // managed DNS record (canonical or wildcard, A or AAAA) for that Home's ID has not yet been
    // withdrawn and confirmed absent through a complete listing.
    const remainingDnsIds = new Set<CloudComputerId>();
    const removedOrphanDnsIds = new Set<CloudComputerId>();
    for (const { id, hostname } of records) {
      const live = desiredById.get(id);
      if (!live) {
        const removed = await clean(`dns:${hostname}`, id, (job) =>
          dns.removeRecords(
            hostname,
            job,
            () => this.#check(id, { operation: "orphan" }, job),
            undefined,
            undefined,
            id,
          ),
        );
        if (!removed) remainingDnsIds.add(id);
        else removedOrphanDnsIds.add(id);
      } else {
        // M3(b): stale-wildcard sweep runs for EVERY state (active, suspended, deleted).
        const expectedWildcard =
          live.state === "active" && live.appHostSuffix ? `*.${live.appHostSuffix}` : undefined;
        if (hostname.startsWith("*.") && hostname !== expectedWildcard) {
          await cleanAfterGrace(
            `dns:${hostname}`,
            id,
            { operation: "mutate", revision: live.revision },
            (job, check) => dns.removeRecords(hostname, job, check, undefined, undefined, id),
          );
        }
      }
    }
    const orphanIdsNeedingConfirm = new Set<CloudComputerId>();
    for (const { id, server } of servers) {
      if (
        server.status !== "deleting" &&
        !desiredById.has(id) &&
        removedOrphanDnsIds.has(id) &&
        !remainingDnsIds.has(id)
      ) {
        orphanIdsNeedingConfirm.add(id);
      }
    }
    for (const { id } of addresses) {
      if (!desiredById.has(id) && removedOrphanDnsIds.has(id) && !remainingDnsIds.has(id)) {
        orphanIdsNeedingConfirm.add(id);
      }
    }
    if (orphanIdsNeedingConfirm.size > 0) {
      try {
        const afterRemoval = await dns.listManaged(signal);
        for (const entry of afterRemoval) {
          if (orphanIdsNeedingConfirm.has(entry.id) && !remainingDnsIds.has(entry.id)) {
            remainingDnsIds.add(entry.id);
            this.#options.onError?.(
              refused(
                "internal",
                `Orphan Cloud Computer ${entry.id} still has managed DNS records after withdrawal`,
              ),
            );
          }
        }
      } catch (error) {
        if (accountRefused(error)) throw error;
        const limited = rateLimited(error);
        if (limited) throw limited;
        this.#options.onError?.(error);
        for (const id of orphanIdsNeedingConfirm) remainingDnsIds.add(id);
      }
    }
    for (const { id, server } of servers) {
      if (server.status === "deleting") continue;
      if (!desiredById.has(id) && remainingDnsIds.has(id)) {
        const key = `vm:${server.id}`;
        present.add(key);
        if (!this.#orphanSeen.has(key)) this.#orphanSeen.set(key, this.#now());
        continue;
      }
      await clean(`vm:${server.id}`, id, (job) =>
        provider.delete(server.id, job, () => this.#check(id, { operation: "orphan" }, job)),
      );
    }
    for (const address of addresses) {
      const { id, generation } = address;
      if (!desiredById.has(id) && remainingDnsIds.has(id)) {
        const key = `address:${id}/${generation}`;
        present.add(key);
        if (!this.#orphanSeen.has(key)) this.#orphanSeen.set(key, this.#now());
        continue;
      }
      await clean(`address:${id}/${generation}`, id, async (job) => {
        await provider.releaseAddress?.(address, job, () =>
          this.#check(id, { operation: "orphan" }, job),
        );
      });
    }
    // An orphan's disks and then its snapshots go last, once no machine of it is left: they are
    // what would bring it back. Its snapshots wait for a sweep that finds no disk of it, since a
    // disk's schedule keeps taking more.
    const withMachines = new Set(servers.map(({ id }) => id));
    for (const disk of disks) {
      const { id, name } = disk;
      if (!desiredById.has(id) && withMachines.has(id)) {
        const key = `disk:${name}`;
        present.add(key);
        if (!this.#orphanSeen.has(key)) this.#orphanSeen.set(key, this.#now());
        continue;
      }
      await clean(`disk:${name}`, id, async (job) => {
        await provider.deleteDisk?.(disk, job, () => this.#check(id, { operation: "orphan" }, job));
      });
    }
    const withDisks = new Set(disks.map(({ id }) => id));
    for (const snapshot of snapshots) {
      const { id, name } = snapshot;
      if (!desiredById.has(id) && (withMachines.has(id) || withDisks.has(id))) {
        const key = `snapshot:${name}`;
        present.add(key);
        if (!this.#orphanSeen.has(key)) this.#orphanSeen.set(key, this.#now());
        continue;
      }
      await clean(`snapshot:${name}`, id, async (job) => {
        await provider.deleteSnapshot?.(snapshot, job, () =>
          this.#check(id, { operation: "orphan" }, job),
        );
      });
    }
    for (const key of this.#orphanSeen.keys()) if (!present.has(key)) this.#orphanSeen.delete(key);
  }

  async #apply(
    computer: CloudComputerDesired,
    ensureFirewall: (signal: AbortSignal, check: () => Promise<void>) => Promise<number>,
    signal: AbortSignal,
  ): Promise<CloudComputerReport | undefined> {
    const { account, provider, dns, discover } = this.#options;
    const { id, generation, revision, state, hostname, appHostSuffix } = computer;
    let current: VmServer | undefined;
    const report = (
      phase: CloudComputerReport["phase"],
      lastError: Failure | null = null,
    ): CloudComputerReport => ({
      id,
      generation,
      revision,
      phase,
      lastError,
      providerServerId: phase !== "deleted" && typeof current?.id === "number" ? current.id : null,
      ...(phase !== "deleted" && typeof current?.id === "string"
        ? { providerServerRef: current.id }
        : {}),
      ipv4: phase === "deleted" ? null : (current?.ipv4 ?? null),
      ipv6: phase === "deleted" || !computer.ipv6Enabled ? null : (current?.ipv6 ?? null),
      observedIdentity: phase === "deleted" ? null : (computer.observedIdentity ?? null),
    });
    // The deadline is judged against the attempt this desired state names, and says so: the
    // account accepts it only for its current attempt. A computer waiting to adopt an existing
    // Opensteer has booted far enough to poll for a transfer and has no readiness deadline while
    // it waits for the owner to move.
    const unready = (phase: "provisioning" | "booting"): CloudComputerReport =>
      !computer.waitingToAdopt &&
      computer.readinessStartedAt &&
      this.#now() - Date.parse(computer.readinessStartedAt) >= this.#options.readinessTimeoutMs
        ? {
            ...report("failed", cloudComputerReadinessDeadline),
            judgedReadinessStartedAt: computer.readinessStartedAt,
          }
        : report(phase);
    const pending = new Map(
      (computer.pendingProviderWrites ?? []).map((write) => [write.token, write]),
    );
    const finish = async (token: string) => {
      await this.#check(id, { operation: "finish-provider-write", token }, signal);
      pending.delete(token);
    };
    const recover = async (write: CloudComputerProviderWrite) => {
      if (!write.recoverAfter || Date.parse(write.recoverAfter) > this.#now()) return;
      if (
        (write.kind === "create" || write.kind === "power-on") &&
        provider.canRecoverWrite &&
        !(await provider.canRecoverWrite(write, signal))
      )
        return;
      await this.#check(
        id,
        {
          operation: "recover-provider-write",
          revision,
          token: write.token,
        },
        signal,
      );
      pending.delete(write.token);
    };
    const observe = async (token: string) => {
      if (pending.has(token)) await finish(token);
    };
    const journal = async <T>(
      kind: CloudComputerProviderWrite["kind"],
      action: (token: string, send: (job: AbortSignal) => Promise<void>) => Promise<T>,
      serverId?: VmServerId,
    ): Promise<T> => {
      const token = randomUUID();
      const write = {
        kind,
        token,
        generation,
        ...(typeof serverId === "number" ? { serverId } : {}),
        ...(typeof serverId === "string" ? { serverRef: serverId } : {}),
      };
      await this.#check(id, { operation: "begin-provider-write", revision, write }, signal);
      pending.set(token, write);
      let result: T;
      try {
        result = await action(token, (job) =>
          this.#check(id, { operation: "send-provider-write", revision, token }, job),
        );
      } catch (error) {
        if (error instanceof ProviderWriteRejected) {
          await finish(token);
          throw error.original;
        }
        if (error instanceof Superseded) await finish(token);
        throw error;
      }
      await finish(token);
      return result;
    };
    const act = async <T>(
      action: (job: AbortSignal, check: () => Promise<void>) => Promise<T>,
      create = false,
    ) => {
      const job = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      const check = () =>
        this.#check(id, { operation: create ? "create" : "mutate", revision }, job);
      await check();
      return action(job, check);
    };
    const withdraw = () =>
      act((job, check) => dns.removeRecords(hostname, job, check, observe, appHostSuffix, id));
    const withdrawAndConfirmAbsence = async (): Promise<boolean> => {
      // Order required so ephemeral IPv6 addresses (released by Compute Engine on stop or delete)
      // and reserved IPv4 addresses can never be reassigned while any managed record still points
      // to them: (i) withdraw every record across all managed zones, (ii) confirm absence through
      // the complete managed listing, (iii) only then stop/delete the VM or release its addresses.
      // The caller names the failure: this may run beside a machine's own operation.
      await withdraw();
      const remaining = (await dns.listManaged(signal)).filter((entry) => entry.id === id);
      if (remaining.length > 0) {
        this.#options.onError?.(
          refused(
            "internal",
            `Cloud Computer ${id} still has managed DNS records after withdrawal`,
          ),
        );
        return false;
      }
      return true;
    };
    const releaseAddresses = async (beforeGeneration?: number) => {
      if (!provider.listManagedAddresses || !provider.releaseAddress) return true;
      // M3(c): refuse to release a machine's addresses until every managed DNS record for this
      // Home's label (canonical and wildcards across all managed zones on delete, or any stale
      // wildcard on replacement cleanup) is confirmed absent.
      const expectedWildcard =
        state === "active" && appHostSuffix ? `*.${appHostSuffix}` : undefined;
      const remaining = (await dns.listManaged(signal)).filter(
        (entry) =>
          entry.id === id &&
          (state !== "active" ||
            (entry.hostname.startsWith("*.") && entry.hostname !== expectedWildcard)),
      );
      if (remaining.length > 0) return false;
      let settled = true;
      for (const address of await provider.listManagedAddresses(signal)) {
        if (
          address.id !== id ||
          (beforeGeneration !== undefined && address.generation >= beforeGeneration)
        )
          continue;
        if (!(await act((job, check) => provider.releaseAddress!(address, job, check))))
          settled = false;
      }
      return settled;
    };
    // A deleted computer's instances take only their auto-delete disks. Any other disk of it (one
    // an operator swapped out or made from a snapshot) holds the owner's data and goes too,
    // before its snapshots, since while it exists its schedule takes more. One an instance still
    // uses is left in place, and the computer stays deleting until it is gone.
    const deleteDisks = async () => {
      if (!provider.listManagedDisks || !provider.deleteDisk) return true;
      let settled = true;
      for (const disk of await provider.listManagedDisks(signal)) {
        if (disk.id !== id) continue;
        if (!(await act((job, check) => provider.deleteDisk!(disk, job, check)))) settled = false;
      }
      return settled;
    };
    // A deleted computer's snapshots go with it, every generation's: Compute keeps them after
    // their disk is gone, and they hold the owner's data.
    const deleteSnapshots = async () => {
      if (!provider.listManagedSnapshots || !provider.deleteSnapshot) return true;
      let settled = true;
      for (const snapshot of await provider.listManagedSnapshots(signal)) {
        if (snapshot.id !== id) continue;
        if (!(await act((job, check) => provider.deleteSnapshot!(snapshot, job, check))))
          settled = false;
      }
      return settled;
    };
    const receiptRecorded = computer.bootstrapReceiptRecorded === true;
    const scrubBootstrap = async (server: VmServer | undefined) => {
      if (
        !receiptRecorded ||
        !server ||
        server.bootstrapMetadata === "absent" ||
        !provider.updateBootstrap
      )
        return;
      try {
        if (!(await act((job, check) => provider.updateBootstrap!(server.id, true, job, check))))
          throw new BootstrapScrubFailure();
      } catch (error) {
        // Only the scrub's own failure is deferred; a stale lease or a refused Account is not.
        if (error instanceof Superseded || accountRefused(error)) throw error;
        const limited = rateLimited(error);
        if (limited) throw limited;
        this.#options.onError?.(
          error instanceof BootstrapScrubFailure ? error : new BootstrapScrubFailure(error),
        );
      }
    };
    let failure: Failure = "The Cloud Computer provider operation failed.";

    try {
      const servers = await provider.find(id, signal, computer);
      if (servers.some((server) => server.generation > generation)) {
        return report("failed", "The provider has a newer Cloud Computer generation.");
      }
      const matching = servers.filter((server) => server.generation === generation);
      const previous = servers.filter((server) => server.generation < generation);
      current = matching[0];

      for (const write of pending.values()) {
        if (
          (write.kind === "create" &&
            servers.some(
              (server) =>
                server.generation === write.generation &&
                (!provider.canRecoverWrite ||
                  server.status === "running" ||
                  server.status === "off"),
            )) ||
          (write.kind === "power-on" &&
            servers.some(
              (server) =>
                server.id === (write.serverRef ?? write.serverId) && server.status === "running",
            ))
        ) {
          await finish(write.token);
        }
      }
      if (state !== "active") {
        // Delete ALWAYS withdraws and confirms DNS absence before touching any VM.
        // Suspend does the same whenever stopping a VM could release an ephemeral IPv6 address
        // (ipv6Enabled or any VM with an IPv6 address). An IPv4-only VM holds a project-reserved
        // static IPv4 that powerOff cannot release, so suspend still powers off compute during a
        // Cloudflare outage while keeping DNS withdrawal failure reported and retried.
        const stopReleasesAddress =
          state === "deleted" ||
          Boolean(computer.ipv6Enabled) ||
          servers.some((server) => server.ipv6 !== null);
        const runVmStopOrDelete = async () => {
          let settled = true;
          for (const server of servers) {
            if (
              provider.canRecoverWrite &&
              server.status === "transitioning" &&
              [...pending.values()].some(
                (write) =>
                  (write.kind === "create" && write.generation === server.generation) ||
                  (write.kind === "power-on" && write.serverRef === server.id),
              )
            ) {
              settled = false;
              continue;
            }
            if (state === "suspended" && server.status === "off") continue;
            if (server.status !== "deleting") {
              if (state === "deleted")
                await act((job, check) => provider.delete(server.id, job, check));
              else await act((job, check) => provider.powerOff(server.id, job, check));
            }
            const seen = await provider.describe(server.id, signal, server.generation);
            if (current?.id === server.id) current = seen;
            if (seen && (state === "deleted" || seen.status !== "off")) settled = false;
          }
          return settled;
        };

        // The complete listing is read only before a machine is stopped or deleted. A Home that
        // has settled (suspended, every machine off) still withdraws by its own names each pass,
        // as it always has, but gives nothing away, so it does not cost a listing of every
        // Home's records on every pass.
        const machineToStop = servers.some(
          (server) => state === "deleted" || server.status !== "off",
        );
        const withdrawn = async (): Promise<boolean> => {
          if (machineToStop) return withdrawAndConfirmAbsence();
          await withdraw();
          return true;
        };

        let vmSettled: boolean;
        if (stopReleasesAddress) {
          failure = "The Cloud Computer DNS operation failed.";
          if (!(await withdrawn())) {
            return report(state === "deleted" ? "deleting" : "provisioning");
          }
          failure = "The Cloud Computer provider operation failed.";
          vmSettled = await runVmStopOrDelete();
        } else {
          const [dnsResult, vmResult] = await Promise.allSettled([
            withdrawn(),
            runVmStopOrDelete(),
          ]);
          for (const result of [dnsResult, vmResult]) {
            if (
              result.status === "rejected" &&
              (accountRefused(result.reason) || result.reason instanceof Superseded)
            )
              throw result.reason;
          }
          // The two ran together, so the failure is named here, by which of them failed.
          failure = "The Cloud Computer provider operation failed.";
          if (vmResult.status === "rejected") throw vmResult.reason;
          if (dnsResult.status === "rejected") {
            failure = "The Cloud Computer DNS operation failed.";
            throw dnsResult.reason;
          }
          if (!dnsResult.value) return report("provisioning");
          vmSettled = vmResult.value;
        }
        if (vmSettled) {
          for (const write of pending.values()) await recover(write);
        }
        let settled = vmSettled && !pending.size;
        if (settled && state === "deleted") settled = await releaseAddresses();
        if (settled && state === "deleted") settled = await deleteDisks();
        if (settled && state === "deleted") settled = await deleteSnapshots();
        if (state === "deleted") return report(settled ? "deleted" : "deleting");
        await scrubBootstrap(current);
        return report(settled ? "suspended" : "provisioning");
      }

      if ([...pending.values()].some(({ kind }) => kind === "dns-a" || kind === "dns-aaaa")) {
        failure = "The Cloud Computer DNS operation failed.";
        if (dns.observeWrites) {
          for (const token of await dns.observeWrites(hostname, signal, appHostSuffix, id))
            await observe(token);
          for (const write of pending.values()) {
            if (write.kind === "dns-a" || write.kind === "dns-aaaa") await recover(write);
          }
        }
        failure = "The Cloud Computer provider operation failed.";
      }
      for (const write of pending.values()) {
        if (write.kind === "create" || write.kind === "power-on") await recover(write);
      }
      if ([...pending.values()].some(({ kind }) => kind === "create"))
        return unready("provisioning");
      if (matching.length > 1)
        return report("failed", "The Cloud Computer has more than one server for this generation.");
      if (current?.status === "deleting") return unready("provisioning");
      if (!current && !computer.bootstrapToken)
        return report("failed", "A bootstrap token is required to create this Cloud Computer.");
      if (!current && computer.bootstrapToken && provider.prepareCreate) {
        // Before anything happens to the machine being replaced.
        await act((job, check) => provider.prepareCreate!({ id, generation }, job, check), true);
      }
      if (previous.some((server) => server.status !== "off")) {
        if (previous.some((old) => old.status === "deleting")) return unready("provisioning");
        failure = "The Cloud Computer DNS operation failed.";
        if (!(await withdrawAndConfirmAbsence())) return unready("provisioning");
        failure = "The Cloud Computer provider operation failed.";
        for (const old of previous) {
          if (old.status !== "off") {
            await act((job, check) => provider.powerOff(old.id, job, check));
            const seen = await provider.describe(old.id, signal, old.generation);
            if (seen && seen.status !== "off") return unready("provisioning");
          }
        }
      }

      // The shared firewall is needed to create a machine and to attach its rule to one, and for
      // nothing else: when it failed this pass, a machine that must be created is reported
      // provisioning (its deadline applies), and one that exists goes on to be powered on, read,
      // discovered and reported as it is, its attachment left for a later pass.
      let firewallId: number | undefined;
      try {
        firewallId = await act((job, check) => ensureFirewall(job, check));
      } catch (error) {
        if (!(error instanceof SharedStepFailed)) throw error;
      }
      if (!current && computer.bootstrapToken) {
        if (firewallId === undefined) return unready("provisioning");
        const userData = renderUserData(
          {
            cloudComputerId: id,
            hostname,
            accountOrigin: this.#options.accountOrigin.origin,
            installerUrl: computer.release.installerUrl,
            installerSha256: computer.release.installerSha256,
            bootstrapToken: computer.bootstrapToken,
          },
          provider.updateBootstrap !== undefined,
        );
        current = await act(
          (job) =>
            journal("create", (token, send) =>
              provider.create(
                {
                  id,
                  generation,
                  region: computer.region ?? this.#options.defaultRegion,
                  serverType: computer.serverType ?? this.#options.defaultServerType,
                  image: this.#options.image,
                  firewallId: firewallId!,
                  userData,
                  requestId: token,
                },
                job,
                () => send(job),
              ),
            ),
          true,
        );
      }
      if (!current) return unready("provisioning");
      if ((computer.providerServerRef ?? computer.providerServerId) !== current.id) {
        // Start the credential clock durably before the stopped VM can make a boot request.
        if (!(await account.report(report("provisioning"), signal))) throw new Superseded();
      }

      const server = current;
      if (
        firewallId !== undefined &&
        !(await act((job, check) =>
          provider.ensureFirewallAttached(server, firewallId, job, check),
        ))
      )
        return unready("provisioning");
      if (
        !receiptRecorded &&
        server.bootstrapMetadata === "pending" &&
        provider.updateBootstrap &&
        !(await act((job, check) => provider.updateBootstrap!(server.id, false, job, check)))
      )
        return unready("provisioning");
      if (current.status === "off") {
        if ([...pending.values()].some(({ kind }) => kind === "power-on"))
          return unready("provisioning");
        await act((job) =>
          journal(
            "power-on",
            (token, send) => provider.powerOn(server.id, job, () => send(job), token),
            server.id,
          ),
        );
        current = await provider.describe(server.id, signal, server.generation);
      }
      if (current?.status !== "running") return unready("provisioning");
      const addresses = { ipv4: current.ipv4, ipv6: computer.ipv6Enabled ? current.ipv6 : null };
      if (!addresses.ipv4 && !addresses.ipv6) return unready("provisioning");

      const pinned = computer.bootCompleted ? computer.observedIdentity : undefined;
      const replies = pinned
        ? await Promise.all(
            [addresses.ipv4, addresses.ipv6]
              .filter((ip) => ip !== null)
              .map((ip) => observed(discover(hostname, ip, signal))),
          )
        : [];
      const invalid =
        pinned &&
        replies.some(
          (identity) =>
            identity === "invalid" ||
            (identity &&
              (identity.deploymentId !== pinned.deploymentId ||
                identity.hostKeyFingerprint !== pinned.hostKeyFingerprint)),
        );
      if (
        invalid ||
        (computer.dnsQuarantined && (!replies.length || replies.some((identity) => !identity)))
      ) {
        try {
          await withdraw();
        } catch (error) {
          if (error instanceof Superseded || accountRefused(error)) throw error;
          this.#options.onError?.(error);
        }
        return report(
          "failed",
          "The Cloud Computer reported a different Home identity for this generation.",
        );
      }
      failure = "The Cloud Computer DNS operation failed.";
      const dnsOutcome = await act((job, check) =>
        dns.ensureRecords(
          hostname,
          addresses,
          job,
          check,
          (type, publish) =>
            journal(type === "A" ? "dns-a" : "dns-aaaa", async (token, send) => {
              await send(job);
              return publish(token);
            }),
          appHostSuffix,
          id,
        ),
      );
      if (dnsOutcome?.appHostSuffixMismatch) {
        const mismatch = dnsOutcome.appHostSuffixMismatch;
        const mismatchKey = `${mismatch.appHostSuffix}\0${mismatch.configuredAppsDomain ?? ""}`;
        if (this.#appHostSuffixMismatches.get(id) !== mismatchKey) {
          this.#appHostSuffixMismatches.set(id, mismatchKey);
          this.#options.onError?.(mismatch);
        }
      } else {
        this.#appHostSuffixMismatches.delete(id);
      }
      if (!replies.length || replies.some((identity) => !identity)) return unready("booting");

      failure = "The Cloud Computer provider operation failed.";
      if (!computer.restoreSnapshot || computer.replacementVerified) {
        for (const old of previous) {
          if (old.status !== "deleting")
            await act((job, check) => provider.delete(old.id, job, check));
          if (await provider.describe(old.id, signal, old.generation)) return unready("booting");
        }
        // Old generations' addresses are released once their machines are gone. This is
        // cleanup of a verified Home: it is retried on the next pass and never holds it back.
        if (generation > 1) {
          try {
            await releaseAddresses(generation);
          } catch (error) {
            if (error instanceof Superseded || accountRefused(error)) throw error;
            const limited = rateLimited(error);
            if (limited) throw limited;
            this.#options.onError?.(error);
          }
        }
      }
      // A disk without the snapshot schedule (made before it, or restored by an operator) is
      // given it here. Like the release above, this never holds back a verified Home.
      try {
        await provider.ensureSnapshotSchedule?.(current.id, signal, () =>
          this.#check(id, { operation: "mutate", revision }, signal),
        );
      } catch (error) {
        if (error instanceof Superseded || accountRefused(error)) throw error;
        const limited = rateLimited(error);
        if (limited) throw limited;
        this.#options.onError?.(error);
      }
      await scrubBootstrap(current);
      return report("ready");
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Superseded || accountRefused(error)) throw error;
      const limited = rateLimited(error);
      if (limited) throw limited;
      this.#options.onError?.(error);
      if (error instanceof ProviderOutcomeUnknown) {
        if (state !== "active") return report(state === "deleted" ? "deleting" : "provisioning");
        // An unobserved create or power-on, or a Home that has not booted (and is not waiting to
        // adopt): still provisioning, and the readiness deadline applies.
        if (
          (!computer.waitingToAdopt && (!computer.bootCompleted || !computer.observedIdentity)) ||
          [...pending.values()].some(({ kind }) => kind === "create" || kind === "power-on")
        )
          return unready("provisioning");
        // This generation's Home booted (or is waiting to adopt); only a later write is
        // unobserved. Report it as not confirmed this pass, never as a Home that missed its
        // deadline.
        return report("booting");
      }
      // A read that failed observed nothing, whatever its status: unknown stays unknown, nothing
      // new is reported, the error is the operator's (onError, the failing-pass digest), and the
      // next pass looks again. A read is known by its request (`request` in http.ts: a GET), and
      // the shared firewall never gets here, so what is left came from a write to this
      // computer's own resources: failed only when the provider or DNS refused it, or when the
      // provider holds a machine of it in another zone.
      if (error instanceof ObservationFailed || !refusedWrite(error)) return undefined;
      return report("failed", failure);
    }
  }
}

/**
 * A write the provider or DNS refused for this computer's own resources (its instance, address,
 * bootstrap or DNS records: an HTTP 4xx other than a rate limit), or the provider's machine of it
 * in another zone, where an operator must act. Not a read, nor the shared firewall: those are
 * `ObservationFailed` and `SharedStepFailed` before they get here.
 */
function refusedWrite(error: unknown): boolean {
  const original = error instanceof ProviderWriteRejected ? error.original : error;
  if (original instanceof ProviderPlacementError) return true;
  return (
    original instanceof RemoteRequestError &&
    (original.service === "Google Compute Engine" || original.service === "Cloudflare") &&
    original.status >= 400 &&
    original.status < 500 &&
    original.status !== 429
  );
}

/** A provider rate limit, whether a read met it or it refused a write before carrying it out. */
function rateLimited(error: unknown): ProviderRateLimited | undefined {
  if (error instanceof ProviderRateLimited) return error;
  if (error instanceof ProviderWriteRejected && error.original instanceof ProviderRateLimited)
    return error.original;
  return undefined;
}
