import { randomUUID } from "node:crypto";
import {
  BrowserPoolHostBootCompleteResponseSchema,
  BrowserPoolHostBootResponseSchema,
  BrowserPoolHostReplaceUnreadyResponseSchema,
  BrowserPoolSlotBumpTermResponseSchema,
  CloudComputerCheckResponseSchema,
  CloudComputerEgressResponseSchema,
  CloudComputerEgressSchema,
  CloudComputerReportResponseSchema,
  ManagedBrowserPoolTargetResponseSchema,
  browserPoolHostBootCompletePath,
  browserPoolHostBootPath,
  browserPoolHostReplaceUnreadyPath,
  browserPoolHostSlotEgressPath,
  browserPoolHostsDesiredPath,
  browserPoolSlotBumpTermPath,
  browserPoolSlotCheckPath,
  browserPoolSlotStatusPath,
  cloudComputerBootPath,
  cloudComputerLeaseHeader,
  cloudComputerLeasePath,
  cloudComputerPoolNetworkPath,
  CloudComputerPoolNetworkResponseSchema,
  cloudComputerStatusPath,
  managedBrowserPoolRegistrationPath,
  managedBrowserPoolTargetPath,
  type BrowserPoolSlotId,
  type CloudComputerId,
} from "@opensteer/control-plane-protocol";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { testBackupVault } from "./backup-erasure.test-support.js";
import type { BackupKeyVault } from "./backup-vault.js";
import { loadCloudComputerConfig } from "./config.js";
import { runCloudComputerOperator } from "./operator.js";

import { browserPoolFixture, integration } from "./browser-pool.test-support.js";

integration("Browser pool Account service", () => {
  const fixture = browserPoolFixture();
  const {
    buildHarness,
    cipher,
    database,
    keyPairSpkiBase64,
    makeEnv,
    makeHomeKeys,
    poolRelease,
    signRegistration,
    signSlotEgress,
    uniformEgressRefusal,
  } = fixture;
  // --- Config & S8 (pooling unset) ---

  it("refuses a pool configuration where slotsPerHost * profileMib exceeds usable durable disk capacity", () => {
    expect(() =>
      loadCloudComputerConfig({
        ...makeEnv("250"),
        OPENSTEER_CLOUD_COMPUTER_POOL_PROFILE_MIB: "2048",
        OPENSTEER_CLOUD_COMPUTER_POOL_PROFILE_DISK_SIZE_GB: "500",
      }),
    ).toThrow(/exceed usable profile disk capacity/u);

    const exact = loadCloudComputerConfig({
      ...makeEnv("225"),
      OPENSTEER_CLOUD_COMPUTER_POOL_PROFILE_MIB: "2048",
      OPENSTEER_CLOUD_COMPUTER_POOL_PROFILE_DISK_SIZE_GB: "500",
    });
    expect(exact?.browserPool?.slotsPerHost).toBe(225);
    expect(exact?.browserPool?.profileMib).toBe(2048);
    expect(exact?.browserPool?.profileDiskSizeGb).toBe(500);
  });

  it("refuses to run Cloud Computers without the pool and creates every one with its browser in it", async () => {
    expect(() => loadCloudComputerConfig(makeEnv())).toThrow(
      "Cloud Computers need the browser pool: set OPENSTEER_CLOUD_COMPUTER_POOL_SLOTS_PER_HOST and OPENSTEER_CLOUD_COMPUTER_POOL_RELEASE_JSON",
    );
    const h = await buildHarness("2");
    try {
      // The provisioner's Home subnet, where it creates the pool hosts too.
      await h.acquireLease("10.128.0.0/20");
      // A free egress endpoint is never handed to the Home: only its pool host holds one (T9).
      await h.cloudStore.addEgressEndpoint({
        url: "https://egress.example.test:8443",
        username: "egress-user",
        password: "egress-password",
      });
      const { accountId, computer } = await h.provisionComputer(1);
      const row = await database
        .selectFrom("cloudComputers")
        .select(["browserMode", "browserSlotErasedAt"])
        .where("id", "=", computer.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ browserMode: "pool", browserSlotErasedAt: null });
      const slots = await database
        .selectFrom("browserPoolSlots")
        .select(["state", "phase", "guestVcpus", "guestMemoryMib", "profileMib"])
        .where("computerId", "=", computer.id)
        .execute();
      expect(slots).toEqual([
        {
          state: "active",
          phase: "preparing",
          guestVcpus: 3,
          guestMemoryMib: 3072,
          profileMib: 2048,
        },
      ]);
      const { boot } = await h.bootAndClaimComputer(computer, accountId);
      expect(boot.browserPool).toBe(true);
      expect(boot).not.toHaveProperty("egress");
      // The only private network its firewall lets it reach: the pool's, on the two ports.
      expect(boot.browserPoolNetwork).toEqual({
        cidr: "10.128.0.0/20",
        agentPort: 7310,
        relayPort: 7312,
      });
    } finally {
      await h.app.close();
    }
  });

  it("erases the browser slot of a Home a fresh one replaces, then gives the fresh Home its own", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, slot } = await h.setupPooledHomeAndHost();
      const liveSlots = () =>
        database
          .selectFrom("browserPoolSlots")
          .select(["slotId", "state", "phase", "hostId", "tombstonedAt"])
          .where("computerId", "=", computer.id)
          .orderBy("createdAt")
          .execute();
      // A reissue makes a new Home: a new deployment that never had the old one's profiles,
      // whose bindings would make its pool host refuse the new Home's whole inventory.
      await h.cloudStore.addBackupTarget({
        endpoint: "https://s3.example.test",
        bucket: "opensteer-backups",
        prefix: `reissue-${randomUUID().slice(0, 8)}`,
        accessKeyId: `ak_${randomUUID()}`,
        secretAccessKey: `sk_${randomUUID()}`,
      });
      await h.cloudStore.mutate(computer.id, "reissue");
      const [deleting] = (await h.getDesiredSlots()).filter((s) => s.slotId === slot.slotId);
      expect(deleting?.state).toBe("deleting");
      const res = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: deleting!.revision,
          term: deleting!.term,
          phase: "deleted",
          controlKey: null,
          slotErased: true,
          profileErased: true,
          credentialsErased: true,
          lastError: null,
        },
      });
      expect(CloudComputerReportResponseSchema.parse(JSON.parse(res.body)).recorded).toBe(true);
      const after = await liveSlots();
      expect(after).toHaveLength(2);
      expect(after[0]).toMatchObject({ slotId: slot.slotId, state: "deleted" });
      expect(after[0]!.tombstonedAt).not.toBeNull();
      expect(after[1]).toMatchObject({ state: "active", phase: "preparing", hostId: null });
      expect(after[1]!.slotId).not.toBe(slot.slotId);
      // The Cloud Computer itself lives on: nothing of its deletion was settled.
      const row = await database
        .selectFrom("cloudComputers")
        .select(["browserSlotErasedAt", "tombstonedAt", "state"])
        .where("id", "=", computer.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ browserSlotErasedAt: null, tombstonedAt: null, state: "active" });
    } finally {
      await h.app.close();
    }
  });

  it("refuses a Cloud Computer's boot, which its installer retries, until the lease has a pool network", async () => {
    // Review C1: this used to boot a pooled Home with no pool network, which then had no path to
    // its browser for good (the network is saved only at install). It is now refused, retryably,
    // and before anything is written: each retry would otherwise add a backup password version
    // to the secret store that nothing refers to.
    const vault = testBackupVault();
    let issued = 0;
    let vaultFails = false;
    const counting: BackupKeyVault = {
      ...vault,
      issue: async (...args) => {
        issued += 1;
        if (vaultFails) throw new Error("Secret Manager is unavailable");
        return vault.issue(...args);
      },
    };
    const h = await buildHarness("2", database, {}, counting);
    try {
      await h.acquireLease();
      const { accountId, computer } = await h.provisionComputer(1);
      // A lease taken before 0040 (or by an older provisioner) has no pool network.
      await sql`update cloud_computer_provisioner_lease set pool_network = null`.execute(database);
      await h.app.inject({
        method: "POST",
        url: cloudComputerStatusPath(computer.id),
        headers: h.leaseHeaders,
        payload: {
          id: computer.id,
          generation: computer.generation,
          revision: computer.revision,
          phase: "provisioning",
          providerServerId: null,
          providerServerRef: `os-${computer.id.replace("_", "-")}-1/1001`,
          ipv4: "192.0.2.10",
          ipv6: null,
          observedIdentity: null,
          lastError: null,
        },
      });
      const bootOnce = () =>
        h.app.inject({
          method: "POST",
          url: cloudComputerBootPath(computer.id),
          payload: { hostname: computer.hostname, bootstrapToken: computer.bootstrapToken },
        });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const refused = await bootOnce();
        // 503: managed-boot.sh exits 1 and systemd tries again; 401/403/409/410 would end it.
        expect(refused.statusCode).toBe(503);
        expect(refused.body).not.toContain("managedHome");
      }
      expect(issued).toBe(0);
      // A vault that fails cannot hide the refusal: it is never reached.
      vaultFails = true;
      const stillRefused = await bootOnce();
      expect(stillRefused.statusCode).toBe(503);
      expect(stillRefused.body).toContain("network is not known yet");
      expect(issued).toBe(0);
      vaultFails = false;
      await h.acquireLease("10.128.0.0/20");
      const { boot } = await h.bootAndClaimComputer(computer, accountId);
      // Exactly one password, issued by the boot that succeeded.
      expect(issued).toBe(1);
      expect(boot.browserPoolNetwork).toEqual({
        cidr: "10.128.0.0/20",
        agentPort: 7310,
        relayPort: 7312,
      });
    } finally {
      await h.app.close();
    }
  });

  it("settles the deletion of a Cloud Computer with no slot left to erase, and waits for one that has", async () => {
    // Review A2: deleted before the account ever gave it a slot (a row moved by 0040), nothing
    // could ever report its erasure, and it stayed Deleting for good.
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      const erased = async (id: string) =>
        (
          await database
            .selectFrom("cloudComputers")
            .select("browserSlotErasedAt")
            .where("id", "=", id as CloudComputerId)
            .executeTakeFirstOrThrow()
        ).browserSlotErasedAt !== null;

      // 1. Bought, then deleted before the first pool pass: its slot was never placed.
      const first = await h.provisionComputer(1);
      await h.cloudStore.mutate(first.computer.id, "delete", first.accountId);
      expect(await erased(first.computer.id)).toBe(true);

      // 2. A row moved by 0040, deleted before it got a slot.
      const second = await h.provisionComputer(2);
      await database
        .deleteFrom("browserPoolSlots")
        .where("computerId", "=", second.computer.id)
        .execute();
      await h.cloudStore.mutate(second.computer.id, "delete", second.accountId);
      expect(await erased(second.computer.id)).toBe(true);

      // 3. A slot it once had, whose erasure was never confirmed: still waits.
      const third = await h.provisionComputer(3);
      await database
        .updateTable("browserPoolSlots")
        .set({
          state: "deleted",
          phase: "deleted",
          tombstonedAt: new Date(),
          profileErasedAt: null,
        })
        .where("computerId", "=", third.computer.id)
        .execute();
      await h.cloudStore.mutate(third.computer.id, "delete", third.accountId);
      expect(await erased(third.computer.id)).toBe(false);
    } finally {
      await h.app.close();
    }
  });

  it("keeps a deleted Cloud Computer waiting while its placed slot's erasure is unconfirmed", async () => {
    const h = await buildHarness("2");
    try {
      const { accountId, computer, slot } = await h.setupPooledHomeAndHost();
      await h.cloudStore.mutate(computer.id, "delete", accountId);
      const row = await database
        .selectFrom("cloudComputers")
        .select(["browserSlotErasedAt", "tombstonedAt"])
        .where("id", "=", computer.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ browserSlotErasedAt: null, tombstonedAt: null });
      const [deleting] = (await h.getDesiredSlots()).filter((s) => s.slotId === slot.slotId);
      expect(deleting?.state).toBe("deleting");
    } finally {
      await h.app.close();
    }
  });

  it("rolls the account's current pool release onto a host only when an operator replaces it (P1)", async () => {
    const h = await buildHarness("2");
    try {
      const { hostId, slot } = await h.setupPooledHomeAndHost();
      const before = (await h.getDesiredHosts()).find((host) => host.id === hostId)!;
      expect(before.release).toEqual(poolRelease);
      // The account now carries a newer pool release (its host agent, guest image and kernel).
      const newer = { ...poolRelease, version: "1.1.0" };
      const h2 = await buildHarness("2", database, {
        OPENSTEER_CLOUD_COMPUTER_POOL_RELEASE_JSON: JSON.stringify(newer),
      });
      try {
        // Until someone asks, the running host keeps the release it runs.
        expect((await h2.getDesiredHosts()).find((host) => host.id === hostId)?.release).toEqual(
          poolRelease,
        );
        const replaced = await h2.cloudStore.operatorReplacePoolHost(hostId);
        // The replace says which release the host will boot.
        expect(replaced).toMatchObject({
          id: hostId,
          generation: before.generation + 1,
          release: newer,
          profileDiskName: before.profileDiskName,
        });
        const listed = (await h2.cloudStore.operatorListPoolHosts()).hosts.find(
          (host) => host.id === hostId,
        );
        expect(listed?.release).toEqual(newer);
        const desired = (await h2.getDesiredHosts()).find((host) => host.id === hostId)!;
        expect(desired.release).toEqual(newer);
        expect(desired.profileDiskName).toBe(before.profileDiskName);
        // Its boot serves the new release, on the same profile disk.
        const window = await h2.openHostBootWindow(hostId, "10.40.0.10");
        const booted = await h2.app.inject({
          method: "POST",
          url: browserPoolHostBootPath(hostId),
          payload: { generation: window.generation, bootstrapToken: window.bootstrapToken },
        });
        expect(booted.statusCode).toBe(200);
        expect(BrowserPoolHostBootResponseSchema.parse(JSON.parse(booted.body)).release).toEqual(
          newer,
        );
        // The slot stays on the host.
        const slots = await database
          .selectFrom("browserPoolSlots")
          .select(["slotId", "hostId", "state"])
          .where("slotId", "=", slot.slotId)
          .execute();
        expect(slots).toEqual([{ slotId: slot.slotId, hostId, state: "active" }]);
      } finally {
        await h2.app.close();
      }
    } finally {
      await h.app.close();
    }
  });

  it("keeps a host's release when the reconciler replaces it on its own (P1)", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const host = (await h.getDesiredHosts())[0]!;
      expect(host.release).toEqual(poolRelease);
      const h2 = await buildHarness("2", database, {
        OPENSTEER_CLOUD_COMPUTER_POOL_RELEASE_JSON: JSON.stringify({
          ...poolRelease,
          version: "1.1.0",
        }),
      });
      try {
        const answer = await h2.app.inject({
          method: "POST",
          url: browserPoolHostReplaceUnreadyPath(host.id),
          headers: h2.leaseHeaders,
          payload: { revision: host.revision, generation: host.generation },
        });
        expect(JSON.parse(answer.body)).toMatchObject({ replaced: true });
        // A release never changes without someone asking.
        expect((await h2.getDesiredHosts()).find((x) => x.id === host.id)?.release).toEqual(
          poolRelease,
        );
      } finally {
        await h2.app.close();
      }
    } finally {
      await h.app.close();
    }
  });

  it("gives the lease back on a clean stop, fenced by its holder, and lets the next take it at once (P2)", async () => {
    const h = await buildHarness("2");
    try {
      const take = (holder: string) =>
        h.app.inject({
          method: "POST",
          url: cloudComputerLeasePath,
          headers: { authorization: "Bearer provisioner-ok" },
          payload: { holder, poolNetwork: "10.40.0.0/20" },
        });
      const giveBack = (holder: string) =>
        h.app.inject({
          method: "DELETE",
          url: cloudComputerLeasePath,
          headers: { authorization: "Bearer provisioner-ok", [cloudComputerLeaseHeader]: holder },
        });
      const first = randomUUID();
      const second = randomUUID();
      expect((await take(first)).statusCode).toBe(200);
      // Held: the next provisioner is refused.
      expect((await take(second)).statusCode).toBe(409);
      // A release by anyone but the holder changes nothing, and is no error.
      const stale = await giveBack(second);
      expect(stale.statusCode).toBe(200);
      expect(JSON.parse(stale.body)).toEqual({ released: false });
      expect((await take(second)).statusCode).toBe(409);
      // The holder's own release frees it: the next takes it at once.
      const released = await giveBack(first);
      expect(JSON.parse(released.body)).toEqual({ released: true });
      expect((await take(second)).statusCode).toBe(200);
      // An old holder releasing again cannot take it from the new one.
      expect(JSON.parse((await giveBack(first)).body)).toEqual({ released: false });
      expect((await take(first)).statusCode).toBe(409);
      // The pool network stays with the lease, so no Home's boot waits for it.
      const network = await sql<{ poolNetwork: string | null }>`
        select host(pool_network) || '/' || masklen(pool_network) as "poolNetwork"
          from cloud_computer_provisioner_lease
      `.execute(database);
      expect(network.rows).toEqual([{ poolNetwork: "10.40.0.0/20" }]);
      // A provisioner that crashed holds it until it runs out (ten minutes).
      const third = randomUUID();
      expect((await take(third)).statusCode).toBe(409);
      fixture.now = new Date(fixture.now.getTime() + 10 * 60_000 + 1);
      expect((await take(third)).statusCode).toBe(200);
    } finally {
      await h.app.close();
    }
  });

  it("tells a booted Home its pool network now, and nobody else (S2)", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease("10.128.0.0/20");
      const { accountId, computer } = await h.provisionComputer(1);
      const { boot } = await h.bootAndClaimComputer(computer, accountId);
      const oidc = boot.managedHome!.oidc;
      const read = (authorization?: string) =>
        h.app.inject({
          method: "GET",
          url: cloudComputerPoolNetworkPath(computer.id),
          ...(authorization ? { headers: { authorization } } : {}),
        });
      const basic = (secret: string) =>
        `Basic ${Buffer.from(`${oidc.clientId}:${secret}`).toString("base64")}`;
      const answer = await read(basic(oidc.clientSecret));
      expect(answer.statusCode).toBe(200);
      expect(CloudComputerPoolNetworkResponseSchema.parse(JSON.parse(answer.body))).toEqual({
        browserPoolNetwork: { cidr: "10.128.0.0/20", agentPort: 7310, relayPort: 7312 },
      });
      // A provisioner that reports another subnet moves every Home at its next maintenance.
      await h.acquireLease("10.130.0.0/20");
      expect(JSON.parse((await read(basic(oidc.clientSecret))).body)).toEqual({
        browserPoolNetwork: { cidr: "10.130.0.0/20", agentPort: 7310, relayPort: 7312 },
      });
      expect((await read()).statusCode).toBe(401);
      expect((await read(basic(`ocs_${"A".repeat(43)}`))).statusCode).toBe(401);
    } finally {
      await h.app.close();
    }
  });

  it("refuses what the provisioner no longer sends: the pool flag and the probe (S9)", async () => {
    const h = await buildHarness("2");
    try {
      const flagged = await h.app.inject({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: { authorization: "Bearer provisioner-ok" },
        payload: { holder: randomUUID(), poolConfigured: true, poolNetwork: "10.40.0.0/20" },
      });
      expect(flagged.statusCode).toBe(400);
      // Review A3: a provisioner whose admin port is a pool port the Homes use would only find
      // out at pool host enrolment, after a VM was made: its lease is refused at its start.
      const colliding = await h.app.inject({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: { authorization: "Bearer provisioner-ok" },
        payload: { holder: randomUUID(), poolNetwork: "10.40.0.0/20", poolAdminPort: 7312 },
      });
      // A configuration error (400), not a held lease (409), which a provisioner waits out.
      expect(colliding.statusCode).toBe(400);
      expect(colliding.body).toContain("admin port 7312");
      const bare = await h.app.inject({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: { authorization: "Bearer provisioner-ok" },
        payload: { holder: randomUUID() },
      });
      expect(bare.statusCode).toBe(400);
      await h.acquireLease();
      const probe = await h.app.inject({
        method: "GET",
        url: `${browserPoolHostsDesiredPath}?probe=true&limit=1`,
        headers: h.leaseHeaders,
      });
      expect(probe.statusCode).toBe(400);
      const page = await h.app.inject({
        method: "GET",
        url: browserPoolHostsDesiredPath,
        headers: h.leaseHeaders,
      });
      expect(JSON.parse(page.body)).not.toHaveProperty("poolEnabled");
    } finally {
      await h.app.close();
    }
  });

  it("gives a live Cloud Computer without a slot one at the configured size", async () => {
    const h = await buildHarness("2", database, {
      OPENSTEER_CLOUD_COMPUTER_POOL_PROFILE_MIB: "1024",
    });
    try {
      await h.acquireLease();
      const { computer } = await h.provisionComputer(1);
      // As a row moved by 0040 is: live, and no slot.
      await database.deleteFrom("browserPoolSlots").where("computerId", "=", computer.id).execute();
      await h.getDesiredSlots();
      const slots = await database
        .selectFrom("browserPoolSlots")
        .select(["state", "phase", "guestVcpus", "guestMemoryMib", "profileMib"])
        .where("computerId", "=", computer.id)
        .execute();
      expect(slots).toEqual([
        {
          state: "active",
          phase: "preparing",
          guestVcpus: 3,
          guestMemoryMib: 3072,
          profileMib: 1024,
        },
      ]);
    } finally {
      await h.app.close();
    }
  });

  // --- W2 placement, draining, concurrency, and T7 lock order ---

  it("places slots onto the ready host with the most free slots and grows host count when full (W2)", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const host1Id = (await h.getDesiredHosts())[0]!.id;
      await h.enrolAndReadyHost(host1Id, "10.40.0.10");

      await h.provisionComputer(2);
      await h.provisionComputer(3);
      const hosts = await h.getDesiredHosts();
      expect(hosts).toHaveLength(2);
      const host2Id = hosts.find((entry) => entry.id !== host1Id)!.id;
      await h.enrolAndReadyHost(host2Id, "10.40.0.11");

      await h.getDesiredHosts();
      const before = await database
        .selectFrom("browserPoolSlots")
        .select(["computerId", "hostId"])
        .where("tombstonedAt", "is", null)
        .execute();
      const counts = new Map<string, number>();
      for (const row of before) {
        if (row.hostId) counts.set(row.hostId, (counts.get(row.hostId) ?? 0) + 1);
      }
      expect(counts.get(host1Id)).toBe(2);
      expect(counts.get(host2Id)).toBe(1);

      const c4 = await h.provisionComputer(4);
      await h.getDesiredHosts();
      const slot4 = await database
        .selectFrom("browserPoolSlots")
        .select(["hostId"])
        .where("computerId", "=", c4.computer.id)
        .executeTakeFirstOrThrow();
      expect(slot4.hostId).toBe(host2Id);
    } finally {
      await h.app.close();
    }
  });

  it("never places a new slot on a draining host", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const host1Id = (await h.getDesiredHosts())[0]!.id;
      await h.enrolAndReadyHost(host1Id, "10.40.0.10");
      await h.getDesiredHosts();

      await runCloudComputerOperator(h.cloudStore, ["pool-host-drain", host1Id]);

      const c2 = await h.provisionComputer(2);
      const hosts = await h.getDesiredHosts();
      expect(hosts).toHaveLength(2);
      const slot2 = await database
        .selectFrom("browserPoolSlots")
        .select(["hostId"])
        .where("computerId", "=", c2.computer.id)
        .executeTakeFirstOrThrow();
      expect(slot2.hostId).toBeNull();

      const host2Id = hosts.find((entry) => entry.id !== host1Id)!.id;
      await h.enrolAndReadyHost(host2Id, "10.40.0.11");
      await h.getDesiredHosts();
      const placed2 = await database
        .selectFrom("browserPoolSlots")
        .select(["hostId"])
        .where("computerId", "=", c2.computer.id)
        .executeTakeFirstOrThrow();
      expect(placed2.hostId).toBe(host2Id);
    } finally {
      await h.app.close();
    }
  });

  it("serializes two Cloud Computers racing for the last free slot without oversubscribing a host", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const host1Id = (await h.getDesiredHosts())[0]!.id;
      await h.enrolAndReadyHost(host1Id, "10.40.0.10");
      await h.getDesiredHosts();

      const c2 = await h.provisionComputer(2);
      const c3 = await h.provisionComputer(3);
      await Promise.all([
        h.getDesiredHosts(),
        h.getDesiredHosts(),
        h.getDesiredSlots(),
        h.getDesiredSlots(),
      ]);

      const slots = await database
        .selectFrom("browserPoolSlots")
        .select(["computerId", "hostId"])
        .where("tombstonedAt", "is", null)
        .execute();
      const onHost1 = slots.filter((row) => row.hostId === host1Id);
      const unplaced = slots.filter((row) => row.hostId === null);
      expect(onHost1).toHaveLength(2);
      expect(unplaced).toHaveLength(1);
      expect([c2.computer.id, c3.computer.id]).toContain(unplaced[0]!.computerId);
      expect(await h.getDesiredHosts()).toHaveLength(2);
    } finally {
      await h.app.close();
    }
  });

  it("serializes concurrent 0-host scale-up calls via the advisory lock so only one host is created (X7)", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);

      const results = await Promise.all([
        h.getDesiredHosts(),
        h.getDesiredHosts(),
        h.getDesiredHosts(),
        h.getDesiredHosts(),
      ]);
      const hostRows = await database.selectFrom("browserPoolHosts").select(["id"]).execute();
      expect(hostRows).toHaveLength(1);
      for (const hosts of results) {
        expect(hosts).toHaveLength(1);
        expect(hosts[0]!.id).toBe(hostRows[0]!.id);
      }
    } finally {
      await h.app.close();
    }
  });

  it("preserves declared lock order in #reconcileCapacity when syncing externally deleted Cloud Computers under OPENSTEER_LOCK_ORDER_MODE=enforce (T7)", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, slot } = await h.setupPooledHomeAndHost();
      // Simulate an external Cloud Computer deletion outside #refreshSubscription (e.g. org offboard).
      await sql`
        update cloud_computers set state = 'deleted', deleted_at = now() where id = ${computer.id}
      `.execute(database);

      // Under OPENSTEER_LOCK_ORDER_MODE=enforce this must sync the slot to deleting without
      // ever locking browser_pool_slots before browser_pool_hosts.
      await h.getDesiredHosts();
      const updated = await database
        .selectFrom("browserPoolSlots")
        .select(["state", "phase"])
        .where("slotId", "=", slot.slotId)
        .executeTakeFirstOrThrow();
      expect(updated).toEqual({ state: "deleting", phase: "deleting" });
    } finally {
      await h.app.close();
    }
  });

  // --- W3 enrolment token guards ---

  it("refuses pool host enrolment when the bootstrap token belongs to another host", async () => {
    const h = await buildHarness("1");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      await h.provisionComputer(2);
      const hosts = await h.getDesiredHosts();
      expect(hosts).toHaveLength(2);
      const hostA = await h.openHostBootWindow(hosts[0]!.id, "10.40.0.10");
      const hostB = await h.openHostBootWindow(hosts[1]!.id, "10.40.0.11");

      const res = await h.app.inject({
        method: "POST",
        url: browserPoolHostBootCompletePath(hostB.id),
        payload: {
          generation: hostB.generation,
          bootstrapToken: hostA.bootstrapToken,
          hostKey: keyPairSpkiBase64().spki,
          relayKey: keyPairSpkiBase64().spki,
        },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await h.app.close();
    }
  });

  it("refuses pool host enrolment when the generation does not match the host", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const hostId = (await h.getDesiredHosts())[0]!.id;
      const host = await h.openHostBootWindow(hostId, "10.40.0.10");

      const wrongGen = await h.app.inject({
        method: "POST",
        url: browserPoolHostBootCompletePath(host.id),
        payload: {
          generation: host.generation + 1,
          bootstrapToken: host.bootstrapToken,
          hostKey: keyPairSpkiBase64().spki,
          relayKey: keyPairSpkiBase64().spki,
        },
      });
      expect(wrongGen.statusCode).toBe(401);

      await runCloudComputerOperator(h.cloudStore, ["pool-host-replace", host.id]);
      await h.openHostBootWindow(host.id, "10.40.0.12");
      const staleGen = await h.app.inject({
        method: "POST",
        url: browserPoolHostBootCompletePath(host.id),
        payload: {
          generation: 1,
          bootstrapToken: host.bootstrapToken,
          hostKey: keyPairSpkiBase64().spki,
          relayKey: keyPairSpkiBase64().spki,
        },
      });
      expect(staleGen.statusCode).toBe(401);
    } finally {
      await h.app.close();
    }
  });

  it("refuses pool host enrolment when the bootstrap token has expired", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const hostId = (await h.getDesiredHosts())[0]!.id;
      const host = await h.openHostBootWindow(hostId, "10.40.0.10");

      fixture.now = new Date(fixture.now.getTime() + 21 * 60_000);
      const res = await h.app.inject({
        method: "POST",
        url: browserPoolHostBootCompletePath(host.id),
        payload: {
          generation: host.generation,
          bootstrapToken: host.bootstrapToken,
          hostKey: keyPairSpkiBase64().spki,
          relayKey: keyPairSpkiBase64().spki,
        },
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await h.app.close();
    }
  });

  it("makes pool host enrolment idempotent when replayed with the same keys", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const hostId = (await h.getDesiredHosts())[0]!.id;
      const { host, hostKey, relayKey, bootstrapToken } = await h.enrolAndReadyHost(
        hostId,
        "10.40.0.10",
      );

      const replay = await h.app.inject({
        method: "POST",
        url: browserPoolHostBootCompletePath(host.id),
        payload: {
          generation: host.generation,
          bootstrapToken,
          hostKey: hostKey.spki,
          relayKey: relayKey.spki,
        },
      });
      expect(replay.statusCode).toBe(200);
      expect(BrowserPoolHostBootCompleteResponseSchema.parse(JSON.parse(replay.body))).toEqual({
        completed: true,
      });
    } finally {
      await h.app.close();
    }
  });

  it("refuses pool host enrolment when replayed with different keys (single-use)", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const hostId = (await h.getDesiredHosts())[0]!.id;
      const { host, hostKey, bootstrapToken } = await h.enrolAndReadyHost(hostId, "10.40.0.10");

      const replayDifferent = await h.app.inject({
        method: "POST",
        url: browserPoolHostBootCompletePath(host.id),
        payload: {
          generation: host.generation,
          bootstrapToken,
          hostKey: keyPairSpkiBase64().spki,
          relayKey: keyPairSpkiBase64().spki,
        },
      });
      expect(replayDifferent.statusCode).toBe(401);

      const row = await database
        .selectFrom("browserPoolHosts")
        .select(["hostPublicKey"])
        .where("id", "=", hostId)
        .executeTakeFirstOrThrow();
      expect(row.hostPublicKey).toBe(hostKey.spki);
    } finally {
      await h.app.close();
    }
  });

  // --- T8 unenrolled host auto-replacement ---

  it("allows replacing an unenrolled host up to twice and refuses auto-replacement once enrolled or after two retries (T8)", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      const hostId = (await h.getDesiredHosts())[0]!.id;

      // Retry 1: gen 1 -> gen 2.
      let host = (await h.getDesiredHosts())[0]!;
      const r1 = BrowserPoolHostReplaceUnreadyResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "POST",
              url: browserPoolHostReplaceUnreadyPath(hostId),
              headers: h.leaseHeaders,
              payload: { revision: host.revision, generation: host.generation },
            })
          ).body,
        ),
      );
      expect(r1).toMatchObject({ replaced: true, generation: 2 });

      // Retry 2: gen 2 -> gen 3.
      host = (await h.getDesiredHosts())[0]!;
      const r2 = BrowserPoolHostReplaceUnreadyResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "POST",
              url: browserPoolHostReplaceUnreadyPath(hostId),
              headers: h.leaseHeaders,
              payload: { revision: host.revision, generation: host.generation },
            })
          ).body,
        ),
      );
      expect(r2).toMatchObject({ replaced: true, generation: 3 });

      // Retry 3: cap of 2 reached -> refused.
      host = (await h.getDesiredHosts())[0]!;
      const r3 = BrowserPoolHostReplaceUnreadyResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "POST",
              url: browserPoolHostReplaceUnreadyPath(hostId),
              headers: h.leaseHeaders,
              payload: { revision: host.revision, generation: host.generation },
            })
          ).body,
        ),
      );
      expect(r3).toEqual({ replaced: false });

      // An enrolled host can NEVER be auto-replaced even if autoReplaceCount === 0.
      await h.enrolAndReadyHost(hostId, "10.40.0.10");
      await sql`
        update browser_pool_hosts set auto_replace_count = 0 where id = ${hostId}
      `.execute(database);
      host = (await h.getDesiredHosts())[0]!;
      const enrolledAttempt = BrowserPoolHostReplaceUnreadyResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "POST",
              url: browserPoolHostReplaceUnreadyPath(hostId),
              headers: h.leaseHeaders,
              payload: { revision: host.revision, generation: host.generation },
            })
          ).body,
        ),
      );
      expect(enrolledAttempt).toEqual({ replaced: false });
    } finally {
      await h.app.close();
    }
  });

  // --- S4 + T9 slot-egress pull guards ---

  it("refuses slot-egress for another host's slot with the uniform refusal", async () => {
    const h = await buildHarness("1");
    try {
      await h.acquireLease();
      await h.provisionComputer(1);
      await h.provisionComputer(2);
      const hosts = await h.getDesiredHosts();
      const host1 = await h.enrolAndReadyHost(hosts[0]!.id, "10.40.0.10");
      await h.enrolAndReadyHost(hosts[1]!.id, "10.40.0.11");
      await h.getDesiredHosts();
      const slots = await database
        .selectFrom("browserPoolSlots")
        .select(["slotId", "hostId"])
        .execute();
      const slotOnHost2 = slots.find((s) => s.hostId === hosts[1]!.id)!;

      const res = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hosts[0]!.id),
        payload: signSlotEgress(
          hosts[0]!.id,
          slotOnHost2.slotId,
          fixture.now.toISOString(),
          host1.hostKey.privateKey,
        ),
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual(uniformEgressRefusal);
    } finally {
      await h.app.close();
    }
  });

  it("refuses slot-egress for an unenrolled host with the uniform refusal", async () => {
    const h = await buildHarness("2");
    try {
      // A host with a placed slot whose replacement has not enrolled yet (enrolledAt/hostPublicKey are null).
      const { hostId, enrolled, slot } = await h.setupPooledHomeAndHost();
      await runCloudComputerOperator(h.cloudStore, ["pool-host-replace", hostId]);

      const res = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
        ),
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual(uniformEgressRefusal);
    } finally {
      await h.app.close();
    }
  });

  it("refuses slot-egress signed with an old generation's host key with the uniform refusal", async () => {
    const h = await buildHarness("2");
    try {
      const { hostId, enrolled, slot } = await h.setupPooledHomeAndHost();
      const oldGen1Key = enrolled.hostKey.privateKey;

      await runCloudComputerOperator(h.cloudStore, ["pool-host-replace", hostId]);
      await h.enrolAndReadyHost(hostId, "10.40.0.12");

      const res = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(hostId, slot.slotId, fixture.now.toISOString(), oldGen1Key),
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual(uniformEgressRefusal);
    } finally {
      await h.app.close();
    }
  });

  it("refuses slot-egress outside the five-minute timestamp window with the uniform refusal", async () => {
    const h = await buildHarness("2");
    try {
      const { hostId, enrolled, slot } = await h.setupPooledHomeAndHost();
      const staleTs = new Date(fixture.now.getTime() - 6 * 60_000).toISOString();

      const res = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(hostId, slot.slotId, staleTs, enrolled.hostKey.privateKey),
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual(uniformEgressRefusal);
    } finally {
      await h.app.close();
    }
  });

  it("refuses slot-egress for a deleting Cloud Computer independently of slot state with the uniform refusal (X7)", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, hostId, enrolled, slot } = await h.setupPooledHomeAndHost();
      // Mark the Cloud Computer deletion_requested_at directly while keeping the slot state='active'
      // so computer.deletionRequestedAt is tested independently of slot.state === 'deleting'.
      await database
        .updateTable("cloudComputers")
        .set({ deletionRequestedAt: fixture.now })
        .where("id", "=", computer.id)
        .execute();
      const slotRow = await database
        .selectFrom("browserPoolSlots")
        .select(["state"])
        .where("slotId", "=", slot.slotId)
        .executeTakeFirstOrThrow();
      expect(slotRow.state).toBe("active");

      const res = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
        ),
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual(uniformEgressRefusal);
    } finally {
      await h.app.close();
    }
  });

  it("refuses slot-egress for a suspended Cloud Computer or a deleting slot with the uniform refusal", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, hostId, enrolled, slot } = await h.setupPooledHomeAndHost();
      await h.cloudStore.mutate(computer.id, "operator-suspend", undefined, "Abuse investigation");

      const suspendedRes = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
        ),
      });
      expect(suspendedRes.statusCode).toBe(401);
      expect(JSON.parse(suspendedRes.body)).toEqual(uniformEgressRefusal);

      // Unsuspend computer, but mark slot deleting -> still refused identically.
      await h.cloudStore.mutate(computer.id, "operator-unsuspend");
      await database
        .updateTable("browserPoolSlots")
        .set({ state: "deleting", phase: "deleting" })
        .where("slotId", "=", slot.slotId)
        .execute();
      const deletingSlotRes = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
          Buffer.alloc(16, 4).toString("base64url"),
        ),
      });
      expect(deletingSlotRes.statusCode).toBe(401);
      expect(JSON.parse(deletingSlotRes.body)).toEqual(uniformEgressRefusal);
    } finally {
      await h.app.close();
    }
  });

  it("returns exact {} when no egress endpoint is assigned, exact {egress} when available, and hides egress password from the pooled Home (S4+T9)", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, claimed, hostId, enrolled, slot } = await h.setupPooledHomeAndHost();

      const emptyRes = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
        ),
      });
      expect(emptyRes.statusCode).toBe(200);
      const emptyBody = JSON.parse(emptyRes.body) as Record<string, unknown>;
      expect(Object.keys(emptyBody)).toEqual([]);
      expect(CloudComputerEgressResponseSchema.parse(emptyBody)).toEqual({});

      await h.cloudStore.addEgressEndpoint({
        url: "https://egress.example.test:8443",
        username: "egress-user",
        password: "egress-password",
        publicAddress: "198.51.100.10",
      });
      const assignedRes = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
          Buffer.alloc(16, 2).toString("base64url"),
        ),
      });
      expect(assignedRes.statusCode).toBe(200);
      const assignedBody = JSON.parse(assignedRes.body) as Record<string, unknown>;
      expect(Object.keys(assignedBody)).toEqual(["egress"]);
      expect(CloudComputerEgressResponseSchema.parse(assignedBody)).toEqual({
        egress: {
          url: "https://egress.example.test:8443",
          username: "egress-user",
          password: "egress-password",
        },
      });

      // T9: The pooled Cloud Computer's own Home must NOT receive the egress password on GET /egress.
      const basicAuth =
        "Basic " +
        Buffer.from(
          `${claimed.boot.managedHome!.oidc.clientId}:${claimed.boot.managedHome!.oidc.clientSecret}`,
        ).toString("base64");
      const homeEgressRes = await h.app.inject({
        method: "GET",
        url: `/v1/cloud-computers/${encodeURIComponent(computer.id)}/egress`,
        headers: { authorization: basicAuth },
      });
      expect(homeEgressRes.statusCode).toBe(200);
      expect(JSON.parse(homeEgressRes.body)).toEqual({});
    } finally {
      await h.app.close();
    }
  });

  it("rate-limits slot-egress per host and slot so one host can fetch egress for many slots at boot and cold-start a slot repeatedly while refusing a flood (T9)", async () => {
    const h = await buildHarness("2");
    try {
      const { hostId, enrolled, slot } = await h.setupPooledHomeAndHost();

      // 35 distinct slot IDs on the same host within the same minute must NOT trigger 429.
      for (let i = 0; i < 35; i++) {
        const fakeSlot = `bps_${randomUUID()}` as BrowserPoolSlotId;
        const res = await h.app.inject({
          method: "POST",
          url: browserPoolHostSlotEgressPath(hostId),
          payload: signSlotEgress(
            hostId,
            fakeSlot,
            fixture.now.toISOString(),
            enrolled.hostKey.privateKey,
            Buffer.alloc(16, i + 1).toString("base64url"),
          ),
        });
        // Refused as unknown slot (401), never 429 rate_limited.
        expect(res.statusCode).toBe(401);
      }

      // Cold-starting the same (hostId, slotId) up to the 30/min limit all succeed (200)...
      for (let i = 0; i < 30; i++) {
        const res = await h.app.inject({
          method: "POST",
          url: browserPoolHostSlotEgressPath(hostId),
          payload: signSlotEgress(
            hostId,
            slot.slotId,
            fixture.now.toISOString(),
            enrolled.hostKey.privateKey,
            Buffer.alloc(16, i + 40).toString("base64url"),
          ),
        });
        expect(res.statusCode).toBe(200);
      }
      // ...and a 31st request in the same minute is refused as a flood (429).
      const flood = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
          Buffer.alloc(16, 99).toString("base64url"),
        ),
      });
      expect(flood.statusCode).toBe(429);
      expect(flood.headers["retry-after"]).toBe("60");
    } finally {
      await h.app.close();
    }
  });

  it("does not allow unauthenticated slot-egress requests to exhaust a verified slot's 30/min rate limit (X5)", async () => {
    const h = await buildHarness("2");
    try {
      const { hostId, enrolled, slot } = await h.setupPooledHomeAndHost();
      const attackerKey = keyPairSpkiBase64();

      // 35 forged/unsigned attempts naming the real (hostId, slotId) are refused 401
      // and must NEVER consume the verified per-slot 30/min bucket.
      for (let i = 0; i < 35; i++) {
        const forged = await h.app.inject({
          method: "POST",
          url: browserPoolHostSlotEgressPath(hostId),
          payload: signSlotEgress(
            hostId,
            slot.slotId,
            fixture.now.toISOString(),
            attackerKey.privateKey,
            Buffer.alloc(16, i + 1).toString("base64url"),
          ),
        });
        expect(forged.statusCode).toBe(401);
        expect(JSON.parse(forged.body)).toEqual(uniformEgressRefusal);
      }

      // Immediately after the 35 forged attempts, the real host still succeeds (200).
      const real = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
          Buffer.alloc(16, 200).toString("base64url"),
        ),
      });
      expect(real.statusCode).toBe(200);
    } finally {
      await h.app.close();
    }
  });

  it("keeps repeated cold-start slot-egress calls idempotent with no second assignment, reflects reassignment, and answers {} only when unassigned", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, hostId, enrolled, slot } = await h.setupPooledHomeAndHost();
      const ep1Id = await h.cloudStore.addEgressEndpoint({
        url: "https://egress-one.example.test:8443",
        username: "user-one",
        password: "password-one",
        publicAddress: "198.51.100.11",
      });
      const ep2Id = await h.cloudStore.addEgressEndpoint({
        url: "https://egress-two.example.test:8443",
        username: "user-two",
        password: "password-two",
        publicAddress: "198.51.100.12",
      });

      const first = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
          Buffer.alloc(16, 1).toString("base64url"),
        ),
      });
      expect(first.statusCode).toBe(200);
      const firstBody = CloudComputerEgressResponseSchema.parse(JSON.parse(first.body));
      expect(firstBody.egress).toBeDefined();
      expect(CloudComputerEgressSchema.parse(firstBody.egress)).toEqual(firstBody.egress);

      // Second and third cold-start calls return the exact same credentials and do NOT assign the second free endpoint.
      for (let i = 2; i <= 3; i++) {
        const repeat = await h.app.inject({
          method: "POST",
          url: browserPoolHostSlotEgressPath(hostId),
          payload: signSlotEgress(
            hostId,
            slot.slotId,
            fixture.now.toISOString(),
            enrolled.hostKey.privateKey,
            Buffer.alloc(16, i).toString("base64url"),
          ),
        });
        expect(repeat.statusCode).toBe(200);
        expect(JSON.parse(repeat.body)).toEqual(firstBody);
      }

      const endpointsAfterRepeats = await database
        .selectFrom("cloudComputerEgressEndpoints")
        .select(["id", "computerId"])
        .where("id", "in", [ep1Id, ep2Id])
        .execute();
      const assignedRows = endpointsAfterRepeats.filter((row) => row.computerId === computer.id);
      const freeRows = endpointsAfterRepeats.filter((row) => row.computerId === null);
      expect(assignedRows).toHaveLength(1);
      expect(freeRows).toHaveLength(1);

      // Reassigning the endpoint takes effect on the next cold start.
      const originalId = assignedRows[0]!.id;
      const replacementId = freeRows[0]!.id;
      await database
        .updateTable("cloudComputerEgressEndpoints")
        .set({ computerId: null, needsRotation: true })
        .where("id", "=", originalId)
        .execute();
      const reassigned = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
          Buffer.alloc(16, 4).toString("base64url"),
        ),
      });
      expect(reassigned.statusCode).toBe(200);
      const reassignedBody = CloudComputerEgressResponseSchema.parse(JSON.parse(reassigned.body));
      expect(reassignedBody.egress?.url).not.toBe(firstBody.egress?.url);

      // When no endpoint is assigned and none is free, the route answers exact {}.
      await database
        .updateTable("cloudComputerEgressEndpoints")
        .set({ computerId: null, needsRotation: true })
        .where("id", "=", replacementId)
        .execute();
      const unassigned = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
          Buffer.alloc(16, 5).toString("base64url"),
        ),
      });
      expect(unassigned.statusCode).toBe(200);
      expect(JSON.parse(unassigned.body)).toEqual({});
    } finally {
      await h.app.close();
    }
  });

  it("normalises https://h, https://h:443, and https://h:8443/ on add, repairs legacy portless rows on the pool route, and never assigns or serves invalid legacy rows (Y6)", async () => {
    const h = await buildHarness("2");
    try {
      const { accountId, hostId, enrolled, slot } = await h.setupPooledHomeAndHost();

      // 1. Add table: https://h -> https://h:443, https://h:8443/ -> https://h:8443; invalid forms refused.
      const idImplicit443 = await h.cloudStore.addEgressEndpoint({
        url: "https://egress-implicit.example.test",
        username: "user-443",
        password: "password-443",
      });
      const idTrailingSlash = await h.cloudStore.addEgressEndpoint({
        url: "https://egress-slash.example.test:8443/",
        username: "user-8443",
        password: "password-8443",
      });
      // Explicit :443 collides with the already-normalised implicit :443 row.
      await expect(
        h.cloudStore.addEgressEndpoint({
          url: "https://egress-implicit.example.test:443",
          username: "user-443-dup",
          password: "password-443-dup",
        }),
      ).rejects.toMatchObject({ code: "conflict" });

      const stored = await database
        .selectFrom("cloudComputerEgressEndpoints")
        .select(["id", "url"])
        .where("id", "in", [idImplicit443, idTrailingSlash])
        .execute();
      expect(stored.find((r) => r.id === idImplicit443)?.url).toBe(
        "https://egress-implicit.example.test:443",
      );
      expect(stored.find((r) => r.id === idTrailingSlash)?.url).toBe(
        "https://egress-slash.example.test:8443",
      );

      for (const bad of [
        {
          url: "https://egress.example.test:0",
          username: "user",
          password: "secret-password",
          pattern: /port/iu,
        },
        {
          url: "https://egress.example.test:8443/path",
          username: "user",
          password: "secret-password",
          pattern: /path/iu,
        },
        {
          url: "https://egress.example.test:8443",
          username: "   ",
          password: "secret-password",
          pattern: /blank/iu,
        },
        {
          url: "https://egress.example.test:8443",
          username: "bad:user",
          password: "secret-password",
          pattern: /':'/u,
        },
        {
          url: "https://egress.example.test:8443",
          username: "user",
          password: "secret\npassword",
          pattern: /control characters/iu,
        },
        {
          url: `https://${"a".repeat(1020)}.example.test:8443`,
          username: "user",
          password: "secret-password",
          pattern: /1024/u,
        },
      ]) {
        await expect(
          h.cloudStore.addEgressEndpoint({
            url: bad.url,
            username: bad.username,
            password: bad.password,
          }),
        ).rejects.toMatchObject({
          code: "bad_request",
          message: expect.stringMatching(bad.pattern),
        });
      }

      // egress-rotate refuses invalid credentials with clear reasons.
      await expect(
        h.cloudStore.rotateEgressEndpoint(idImplicit443, {
          username: "bad:user",
          password: "new-password",
        }),
      ).rejects.toMatchObject({
        code: "bad_request",
        message: expect.stringMatching(/':'/u),
      });
      await expect(
        h.cloudStore.rotateEgressEndpoint(idImplicit443, {
          username: "good-user",
          password: "bad\tpassword",
        }),
      ).rejects.toMatchObject({
        code: "bad_request",
        message: expect.stringMatching(/control characters/iu),
      });

      // Clear the two added endpoints so we can test legacy DB rows cleanly.
      await database.deleteFrom("cloudComputerEgressEndpoints").execute();

      // 2. Insert a BROKEN legacy row (ordered FIRST by id) and a portless legacy row (ordered SECOND by id).
      const brokenId = "00000000-0000-4000-8000-000000000001";
      const legacy443Id = "00000000-0000-4000-8000-000000000002";
      await database
        .insertInto("cloudComputerEgressEndpoints")
        .values([
          {
            id: brokenId,
            url: "https://broken.example.test:8443/badpath",
            username: "broken-user",
            publicAddress: null,
            computerId: null,
            sealedPassword: cipher.seal(`egress:${brokenId}`, 1, "broken-password"),
            needsRotation: false,
            retired: false,
          },
          {
            id: legacy443Id,
            url: "https://legacy-443.example.test",
            username: "legacy-user",
            publicAddress: null,
            computerId: null,
            sealedPassword: cipher.seal(`egress:${legacy443Id}`, 1, "legacy-password"),
            needsRotation: false,
            retired: false,
          },
        ])
        .execute();

      // Pool host slot-egress MUST skip brokenId and assign legacy443Id, serving it normalised with :443!
      const poolRes = await h.app.inject({
        method: "POST",
        url: browserPoolHostSlotEgressPath(hostId),
        payload: signSlotEgress(
          hostId,
          slot.slotId,
          fixture.now.toISOString(),
          enrolled.hostKey.privateKey,
        ),
      });
      expect(poolRes.statusCode).toBe(200);
      expect(JSON.parse(poolRes.body)).toEqual({
        egress: {
          url: "https://legacy-443.example.test:443",
          username: "legacy-user",
          password: "legacy-password",
        },
      });
      const brokenRowAfter = await database
        .selectFrom("cloudComputerEgressEndpoints")
        .select(["computerId", "url"])
        .where("id", "=", brokenId)
        .executeTakeFirstOrThrow();
      expect(brokenRowAfter.computerId).toBeNull();

      // egress-list flags brokenId with invalidReason (without modifying DB) and does NOT flag legacy443Id (repairs cleanly).
      const listed = (await runCloudComputerOperator(h.cloudStore, ["egress-list"])) as Array<{
        id: string;
        url: string;
        invalidReason?: string;
      }>;
      expect(listed.find((entry) => entry.id === legacy443Id)?.invalidReason).toBeUndefined();
      expect(listed.find((entry) => entry.id === brokenId)).toMatchObject({
        id: brokenId,
        url: "https://broken.example.test:8443/badpath",
        invalidReason: expect.stringMatching(/path/iu),
      });

      void accountId;
    } finally {
      await h.app.close();
    }
  });

  // --- W4 + S5 + T4 Home key registration guards ---

  it("refuses Home key registration without a signature", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      const { accountId, computer } = await h.provisionComputer(1);
      const { hostCredential } = await h.bootAndClaimComputer(computer, accountId);

      const res = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${hostCredential}` },
        payload: {
          document: {
            purpose: "opensteer-managed-browser-pool-registration",
            documentVersion: 1,
            cloudComputerId: computer.id,
            issuedAt: fixture.now.toISOString(),
            keys: makeHomeKeys(),
          },
        },
      });
      expect(res.statusCode).toBe(400);
    } finally {
      await h.app.close();
    }
  });

  it("refuses Home key registration signed by another key than the Home's pinned key", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      const { accountId, computer } = await h.provisionComputer(1);
      const { hostCredential } = await h.bootAndClaimComputer(computer, accountId);
      const attackerKey = keyPairSpkiBase64();

      const res = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${hostCredential}` },
        payload: signRegistration(
          computer.id,
          fixture.now.toISOString(),
          makeHomeKeys(),
          attackerKey.privateKey,
        ),
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await h.app.close();
    }
  });

  it("refuses Home key registration naming another Cloud Computer", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      const c1 = await h.provisionComputer(1);
      const c2 = await h.provisionComputer(2);
      const claimed1 = await h.bootAndClaimComputer(c1.computer, c1.accountId);

      const res = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${claimed1.hostCredential}` },
        payload: signRegistration(
          c2.computer.id,
          fixture.now.toISOString(),
          makeHomeKeys(),
          claimed1.hostKey.privateKey,
        ),
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await h.app.close();
    }
  });

  it("refuses Home key registration older than five minutes", async () => {
    const h = await buildHarness("2");
    try {
      await h.acquireLease();
      const { accountId, computer } = await h.provisionComputer(1);
      const { hostCredential, hostKey } = await h.bootAndClaimComputer(computer, accountId);
      const expiredTs = new Date(fixture.now.getTime() - 6 * 60_000).toISOString();

      const res = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${hostCredential}` },
        payload: signRegistration(computer.id, expiredTs, makeHomeKeys(), hostKey.privateKey),
      });
      expect(res.statusCode).toBe(401);
    } finally {
      await h.app.close();
    }
  });

  it("keeps Home key registration idempotent on replay within five minutes without bumping term", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, claimed, homeKeys, slot } = await h.setupPooledHomeAndHost();
      const firstIssuedAt = fixture.now.toISOString();
      expect(slot.term).toBe(1);

      // Byte-identical replay 60s later -> idempotent, no term bump.
      fixture.now = new Date(fixture.now.getTime() + 60_000);
      const exactReplay = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${claimed.hostCredential}` },
        payload: signRegistration(computer.id, firstIssuedAt, homeKeys, claimed.hostKey.privateKey),
      });
      expect(exactReplay.statusCode).toBe(200);
      expect((await h.getDesiredSlots())[0]!.term).toBe(1);

      // Newer timestamp with identical keys -> still idempotent, no term bump.
      const newerReplay = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${claimed.hostCredential}` },
        payload: signRegistration(
          computer.id,
          fixture.now.toISOString(),
          homeKeys,
          claimed.hostKey.privateKey,
        ),
      });
      expect(newerReplay.statusCode).toBe(200);
      expect((await h.getDesiredSlots())[0]!.term).toBe(1);
    } finally {
      await h.app.close();
    }
  });

  it("refuses an older or same-timestamp non-identical Home key registration to prevent replay downgrade (T4)", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, claimed, homeKeys: keysA } = await h.setupPooledHomeAndHost();
      const tsA = fixture.now.toISOString();
      const docA = signRegistration(computer.id, tsA, keysA, claimed.hostKey.privateKey);

      // Register newer keys B at tsB = tsA + 10s -> succeeds and raises term to 2.
      fixture.now = new Date(fixture.now.getTime() + 10_000);
      const tsB = fixture.now.toISOString();
      const keysB = makeHomeKeys("tk-2");
      const docB = signRegistration(computer.id, tsB, keysB, claimed.hostKey.privateKey);
      const rotRes = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${claimed.hostCredential}` },
        payload: docB,
      });
      expect(rotRes.statusCode).toBe(200);
      expect((await h.getDesiredSlots())[0]!.term).toBe(2);

      // Replaying older signed docA (still inside 5-minute window!) must be refused (401),
      // leaving keysB in place and term at 2.
      const replayOld = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${claimed.hostCredential}` },
        payload: docA,
      });
      expect(replayOld.statusCode).toBe(401);
      const slotAfterOld = (await h.getDesiredSlots())[0]!;
      expect(slotAfterOld.term).toBe(2);
      expect(slotAfterOld.keys?.homeKey).toBe(keysB.homeKey);

      // Different keys at the exact same timestamp tsB must also be refused (401).
      const keysC = makeHomeKeys("tk-3");
      const sameTsDifferent = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${claimed.hostCredential}` },
        payload: signRegistration(computer.id, tsB, keysC, claimed.hostKey.privateKey),
      });
      expect(sameTsDifferent.statusCode).toBe(401);
      expect((await h.getDesiredSlots())[0]!.term).toBe(2);
    } finally {
      await h.app.close();
    }
  });

  it("raises slot term once when Home registers changed keys and returns preparing until applied", async () => {
    const h = await buildHarness("2");
    try {
      const { computer, claimed, slot } = await h.setupPooledHomeAndHost();
      const controlKey1 = keyPairSpkiBase64().spki;
      const ready1 = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: slot.revision,
          term: 1,
          phase: "ready",
          controlKey: controlKey1,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(ready1.statusCode).toBe(200);

      fixture.now = new Date(fixture.now.getTime() + 5_000);
      const rotated = makeHomeKeys("tk-2");
      const rotRes = await h.app.inject({
        method: "PUT",
        url: managedBrowserPoolRegistrationPath,
        headers: { authorization: `Bearer ${claimed.hostCredential}` },
        payload: signRegistration(
          computer.id,
          fixture.now.toISOString(),
          rotated,
          claimed.hostKey.privateKey,
        ),
      });
      expect(rotRes.statusCode).toBe(200);
      expect(ManagedBrowserPoolTargetResponseSchema.parse(JSON.parse(rotRes.body))).toEqual({
        status: "preparing",
      });

      const afterRot = (await h.getDesiredSlots())[0]!;
      expect(afterRot.term).toBe(2);

      const ready2 = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: afterRot.revision,
          term: 2,
          phase: "ready",
          controlKey: controlKey1,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(CloudComputerReportResponseSchema.parse(JSON.parse(ready2.body)).recorded).toBe(true);
      const target = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(target.status).toBe("ready");
      expect(target.target?.term).toBe(2);
    } finally {
      await h.app.close();
    }
  });

  // --- Monotonic term & bump-term compare-and-set ---

  it("never lowers or skips a slot term across bump-term, check-slot, and status reports", async () => {
    const h = await buildHarness("2");
    try {
      const { slot } = await h.setupPooledHomeAndHost();

      // Wrong expectedTerm (skipped) refused.
      expect(
        BrowserPoolSlotBumpTermResponseSchema.parse(
          JSON.parse(
            (
              await h.app.inject({
                method: "POST",
                url: browserPoolSlotBumpTermPath(slot.slotId),
                headers: h.leaseHeaders,
                payload: { revision: slot.revision, expectedTerm: 2 },
              })
            ).body,
          ),
        ),
      ).toEqual({ bumped: false });

      // Stale revision refused.
      expect(
        BrowserPoolSlotBumpTermResponseSchema.parse(
          JSON.parse(
            (
              await h.app.inject({
                method: "POST",
                url: browserPoolSlotBumpTermPath(slot.slotId),
                headers: h.leaseHeaders,
                payload: { revision: slot.revision + 99, expectedTerm: 1 },
              })
            ).body,
          ),
        ),
      ).toEqual({ bumped: false });

      // Pending agent write blocks bump-term.
      const pendingToken = randomUUID();
      await h.app.inject({
        method: "POST",
        url: browserPoolSlotCheckPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          operation: "begin-agent-write",
          revision: slot.revision,
          write: { token: pendingToken, kind: "create", term: 1, hostId: slot.hostId },
        },
      });
      expect(
        BrowserPoolSlotBumpTermResponseSchema.parse(
          JSON.parse(
            (
              await h.app.inject({
                method: "POST",
                url: browserPoolSlotBumpTermPath(slot.slotId),
                headers: h.leaseHeaders,
                payload: { revision: slot.revision, expectedTerm: 1 },
              })
            ).body,
          ),
        ),
      ).toEqual({ bumped: false });
      await h.app.inject({
        method: "POST",
        url: browserPoolSlotCheckPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: { operation: "finish-agent-write", token: pendingToken },
      });

      // Valid bump raises term strictly by +1 (1 -> 2).
      const bumped = BrowserPoolSlotBumpTermResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "POST",
              url: browserPoolSlotBumpTermPath(slot.slotId),
              headers: h.leaseHeaders,
              payload: { revision: slot.revision, expectedTerm: 1 },
            })
          ).body,
        ),
      );
      expect(bumped).toEqual({ bumped: true, term: 2, revision: slot.revision + 1 });

      // Lower expectedTerm refused.
      expect(
        BrowserPoolSlotBumpTermResponseSchema.parse(
          JSON.parse(
            (
              await h.app.inject({
                method: "POST",
                url: browserPoolSlotBumpTermPath(slot.slotId),
                headers: h.leaseHeaders,
                payload: { revision: bumped.revision!, expectedTerm: 1 },
              })
            ).body,
          ),
        ),
      ).toEqual({ bumped: false });

      // Status reports and begin-agent-write with lowered (1) or skipped (3) term refused.
      for (const badTerm of [1, 3]) {
        const res = await h.app.inject({
          method: "POST",
          url: browserPoolSlotStatusPath(slot.slotId),
          headers: h.leaseHeaders,
          payload: {
            slotId: slot.slotId,
            hostGeneration: 1,
            revision: bumped.revision!,
            term: badTerm,
            phase: "ready",
            controlKey: keyPairSpkiBase64().spki,
            slotErased: false,
            profileErased: false,
            credentialsErased: false,
            lastError: null,
          },
        });
        expect(CloudComputerReportResponseSchema.parse(JSON.parse(res.body)).recorded).toBe(false);

        const checkRes = await h.app.inject({
          method: "POST",
          url: browserPoolSlotCheckPath(slot.slotId),
          headers: h.leaseHeaders,
          payload: {
            operation: "begin-agent-write",
            revision: bumped.revision!,
            write: { token: randomUUID(), kind: "create", term: badTerm, hostId: slot.hostId },
          },
        });
        expect(CloudComputerCheckResponseSchema.parse(JSON.parse(checkRes.body)).allowed).toBe(
          false,
        );
      }
    } finally {
      await h.app.close();
    }
  });

  // --- T5 stale hostGeneration on slot report + S6/S7 convergence ---

  it("refuses a slot status report whose hostGeneration does not match the host's current generation (T5)", async () => {
    const h = await buildHarness("2");
    try {
      const { claimed, hostId, slot } = await h.setupPooledHomeAndHost();
      // Host is replaced and enrols at generation 2 while a delayed gen-1 ready report arrives.
      await runCloudComputerOperator(h.cloudStore, ["pool-host-replace", hostId]);
      await h.enrolAndReadyHost(hostId, "10.40.0.12");

      const staleGenReport = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: slot.revision,
          term: 1,
          phase: "ready",
          controlKey: keyPairSpkiBase64().spki,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(
        CloudComputerReportResponseSchema.parse(JSON.parse(staleGenReport.body)).recorded,
      ).toBe(false);

      // Target must stay preparing (never publish a mixed gen-1 controlKey + gen-2 hostKey).
      const target = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(target).toEqual({ status: "preparing" });
    } finally {
      await h.app.close();
    }
  });

  it("converges Home target across pool host replacement with bumped term and new host keys (S6+S7)", async () => {
    const h = await buildHarness("2");
    try {
      const { claimed, hostId, slot } = await h.setupPooledHomeAndHost();
      expect(claimed.boot.browserPool).toBe(true);
      expect(claimed.boot).not.toHaveProperty("egress");

      const controlKey1 = keyPairSpkiBase64().spki;
      await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: slot.revision,
          term: 1,
          phase: "ready",
          controlKey: controlKey1,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });

      await runCloudComputerOperator(h.cloudStore, ["pool-host-replace", hostId]);
      const duringReplace = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(duringReplace).toEqual({ status: "preparing" });

      const gen2 = await h.enrolAndReadyHost(hostId, "10.40.0.12");
      const slotAfterReplace = (await h.getDesiredSlots())[0]!;
      expect(slotAfterReplace.hostGeneration).toBe(2);

      const bumped = BrowserPoolSlotBumpTermResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "POST",
              url: browserPoolSlotBumpTermPath(slot.slotId),
              headers: h.leaseHeaders,
              payload: {
                revision: slotAfterReplace.revision,
                expectedTerm: slotAfterReplace.term,
              },
            })
          ).body,
        ),
      );
      expect(bumped).toEqual({ bumped: true, term: 2, revision: slotAfterReplace.revision + 1 });

      const controlKey2 = keyPairSpkiBase64().spki;
      await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 2,
          revision: bumped.revision!,
          term: 2,
          phase: "ready",
          controlKey: controlKey2,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });

      const converged = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(converged).toEqual({
        status: "ready",
        target: {
          kind: "managed-pool",
          agentUrl: "http://10.40.0.12:7310",
          slotId: slot.slotId,
          term: 2,
          agentKey: controlKey2,
          hostKey: gen2.hostKey.spki,
          relay: {
            host: "10.40.0.12",
            port: 7312,
            relayHostKey: gen2.relayKey.spki,
          },
        },
      });
    } finally {
      await h.app.close();
    }
  });

  // --- W10 + T1 accumulated deletion evidence ---

  it("settles slot and Cloud Computer deletion when erased, profileErased, and credentialsErased accumulate across separate reports (W10+T1)", async () => {
    const h = await buildHarness("2");
    try {
      const { accountId, computer, hostId, slot } = await h.setupPooledHomeAndHost();

      await expect(
        runCloudComputerOperator(h.cloudStore, ["pool-host-delete", hostId]),
      ).rejects.toMatchObject({ code: "conflict" });

      await h.cloudStore.mutate(computer.id, "delete", accountId);
      const compAfterDelete = await database
        .selectFrom("cloudComputers")
        .select(["state", "revision", "generation"])
        .where("id", "=", computer.id)
        .executeTakeFirstOrThrow();
      expect(compAfterDelete.state).toBe("deleted");

      await h.app.inject({
        method: "POST",
        url: cloudComputerStatusPath(computer.id),
        headers: h.leaseHeaders,
        payload: {
          id: computer.id,
          generation: compAfterDelete.generation,
          revision: compAfterDelete.revision,
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          ipv6: null,
          observedIdentity: null,
          lastError: null,
        },
      });

      const beforeSlotErased = await database
        .selectFrom("cloudComputers")
        .select(["vmDestroyedAt", "backupsUnreadableAt", "browserSlotErasedAt", "tombstonedAt"])
        .where("id", "=", computer.id)
        .executeTakeFirstOrThrow();
      expect(beforeSlotErased.vmDestroyedAt).not.toBeNull();
      expect(beforeSlotErased.backupsUnreadableAt).not.toBeNull();
      expect(beforeSlotErased.browserSlotErasedAt).toBeNull();
      expect(beforeSlotErased.tombstonedAt).toBeNull();

      const deletingSlot = (await h.getDesiredSlots())[0]!;
      expect(deletingSlot.state).toBe("deleting");

      // Premature phase:"deleted" with only 2 of 3 bits is refused.
      for (const partial of [
        { slotErased: false, profileErased: true, credentialsErased: true },
        { slotErased: true, profileErased: false, credentialsErased: true },
        { slotErased: true, profileErased: true, credentialsErased: false },
      ]) {
        const res = await h.app.inject({
          method: "POST",
          url: browserPoolSlotStatusPath(slot.slotId),
          headers: h.leaseHeaders,
          payload: {
            slotId: slot.slotId,
            hostGeneration: 1,
            revision: deletingSlot.revision,
            term: deletingSlot.term,
            phase: "deleted",
            controlKey: null,
            ...partial,
            lastError: null,
          },
        });
        expect(res.statusCode).toBe(200);
        expect(CloudComputerReportResponseSchema.parse(JSON.parse(res.body)).recorded).toBe(false);
      }

      // T1: Evidence arrives across 3 separate reports:
      // Report 1 records slotErased only (phase: "deleting").
      const r1 = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: deletingSlot.revision,
          term: deletingSlot.term,
          phase: "deleting",
          controlKey: null,
          slotErased: true,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(CloudComputerReportResponseSchema.parse(JSON.parse(r1.body)).recorded).toBe(true);

      // Report 2 records profileErased only (still missing credentialsErased -> premature deleted refused).
      const r2 = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: deletingSlot.revision,
          term: deletingSlot.term,
          phase: "deleting",
          controlKey: null,
          slotErased: false,
          profileErased: true,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(CloudComputerReportResponseSchema.parse(JSON.parse(r2.body)).recorded).toBe(true);

      const stillMissingCreds = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: deletingSlot.revision,
          term: deletingSlot.term,
          phase: "deleted",
          controlKey: null,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(
        CloudComputerReportResponseSchema.parse(JSON.parse(stillMissingCreds.body)).recorded,
      ).toBe(false);

      // Report 3 carries ONLY credentialsErased:true (with slotErased/profileErased already accumulated) -> settles!
      const r3 = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: deletingSlot.revision,
          term: deletingSlot.term,
          phase: "deleted",
          controlKey: null,
          slotErased: false,
          profileErased: false,
          credentialsErased: true,
          lastError: null,
        },
      });
      expect(CloudComputerReportResponseSchema.parse(JSON.parse(r3.body)).recorded).toBe(true);

      const afterSlotErased = await database
        .selectFrom("cloudComputers")
        .select(["browserSlotErasedAt", "tombstonedAt", "phase"])
        .where("id", "=", computer.id)
        .executeTakeFirstOrThrow();
      expect(afterSlotErased.browserSlotErasedAt).not.toBeNull();
      expect(afterSlotErased.tombstonedAt).not.toBeNull();
      expect(afterSlotErased.phase).toBe("deleted");

      await runCloudComputerOperator(h.cloudStore, ["pool-host-delete", hostId]);
      const deletingHost = (await h.getDesiredHosts()).find((entry) => entry.id === hostId)!;
      expect(deletingHost.state).toBe("deleted");
    } finally {
      await h.app.close();
    }
  });

  it("resets failed active slots via pool-slot-retry and pool-host-replace while keeping lastError until ready (X2)", async () => {
    const h = await buildHarness("2");
    try {
      const { hostId, slot } = await h.setupPooledHomeAndHost();

      const failRes = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: slot.revision,
          term: slot.term,
          phase: "failed",
          controlKey: null,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: "This host's profile disk is full.",
        },
      });
      expect(CloudComputerReportResponseSchema.parse(JSON.parse(failRes.body)).recorded).toBe(true);

      const failedDesired = (await h.getDesiredSlots())[0]!;
      expect(failedDesired.phase).toBe("failed");
      expect(failedDesired.failedAt).toBe(fixture.now.toISOString());

      // Operator pool-slot-retry immediately resets phase -> preparing, clears failedAt, keeps lastError visible.
      const retryOut = await runCloudComputerOperator(h.cloudStore, [
        "pool-slot-retry",
        slot.slotId,
      ]);
      expect(retryOut).toMatchObject({ slotId: slot.slotId, phase: "preparing" });

      const afterRetryRow = await database
        .selectFrom("browserPoolSlots")
        .select(["phase", "lastError", "revision"])
        .where("slotId", "=", slot.slotId)
        .executeTakeFirstOrThrow();
      expect(afterRetryRow.phase).toBe("preparing");
      expect(afterRetryRow.lastError).toBe("This host's profile disk is full.");
      const afterRetryDesired = (await h.getDesiredSlots())[0]!;
      expect(afterRetryDesired.phase).toBe("preparing");
      expect(afterRetryDesired.failedAt).toBeUndefined();

      // Fail it again, then replace the host: replacement also resets failed active slots to preparing, keeping lastError.
      await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: afterRetryRow.revision,
          term: slot.term,
          phase: "failed",
          controlKey: null,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: "The pool host rejected the slot administration request.",
        },
      });
      await runCloudComputerOperator(h.cloudStore, ["pool-host-replace", hostId]);

      const afterReplaceRow = await database
        .selectFrom("browserPoolSlots")
        .select(["phase", "lastError"])
        .where("slotId", "=", slot.slotId)
        .executeTakeFirstOrThrow();
      expect(afterReplaceRow.phase).toBe("preparing");
      expect(afterReplaceRow.lastError).toBe(
        "The pool host rejected the slot administration request.",
      );
    } finally {
      await h.app.close();
    }
  });

  it("ignores slotErased, profileErased, and credentialsErased flags reported while a slot is active (X5)", async () => {
    const h = await buildHarness("2");
    try {
      const { slot } = await h.setupPooledHomeAndHost();

      const res = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: slot.revision,
          term: slot.term,
          phase: "ready",
          controlKey: keyPairSpkiBase64().spki,
          slotErased: true,
          profileErased: true,
          credentialsErased: true,
          lastError: null,
        },
      });
      expect(CloudComputerReportResponseSchema.parse(JSON.parse(res.body)).recorded).toBe(true);

      const row = await database
        .selectFrom("browserPoolSlots")
        .select(["slotErasedAt", "profileErasedAt", "credentialsErasedAt"])
        .where("slotId", "=", slot.slotId)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({
        slotErasedAt: null,
        profileErasedAt: null,
        credentialsErasedAt: null,
      });
    } finally {
      await h.app.close();
    }
  });

  it("reports per-host liveSlotCount in desiredHosts and prevents slot placement from interleaving with operatorDeleteHost in both lock orders (Z8)", async () => {
    const h = await buildHarness("2");
    try {
      const { computer: ccA, hostId } = await h.setupPooledHomeAndHost();

      // Host now holds 1 active non-tombstoned slot.
      let hosts = await h.getDesiredHosts();
      expect(hosts.find((row) => row.id === hostId)?.liveSlotCount).toBe(1);

      // Mark ccA deleted -> slot moves to deleting (still non-tombstoned!) -> liveSlotCount stays 1.
      await database
        .updateTable("cloudComputers")
        .set({ state: "deleted", deletionRequestedAt: fixture.now })
        .where("id", "=", ccA.id)
        .execute();
      await h.getDesiredSlots();
      hosts = await h.getDesiredHosts();
      expect(hosts.find((row) => row.id === hostId)?.liveSlotCount).toBe(1);

      // Tombstone ccA's slot -> liveSlotCount drops to 0.
      const deletingSlot = (await h.getDesiredSlots())[0]!;
      const eraseRes = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(deletingSlot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: deletingSlot.slotId,
          hostGeneration: deletingSlot.hostGeneration,
          revision: deletingSlot.revision,
          term: deletingSlot.term,
          phase: "deleted",
          controlKey: null,
          slotErased: true,
          profileErased: true,
          credentialsErased: true,
          lastError: null,
        },
      });
      expect(eraseRes.statusCode).toBe(200);
      hosts = await h.getDesiredHosts();
      expect(hosts.find((row) => row.id === hostId)?.liveSlotCount).toBe(0);

      const registerUnplacedSlot = async (n: number) => {
        const { accountId, computer } = await h.provisionComputer(n);
        const claimed = await h.bootAndClaimComputer(computer, accountId);
        const regRes = await h.app.inject({
          method: "PUT",
          url: managedBrowserPoolRegistrationPath,
          headers: { authorization: `Bearer ${claimed.hostCredential}` },
          payload: signRegistration(
            computer.id,
            fixture.now.toISOString(),
            makeHomeKeys(`tk-${n}`),
            claimed.hostKey.privateKey,
          ),
        });
        expect(regRes.statusCode).toBe(200);
        return computer;
      };

      const waitForLockWaiters = async (expectedCount: number) => {
        await vi.waitFor(async () => {
          const result = await sql<{ count: string }>`
            select count(*)::text as count
            from pg_stat_activity
            where datname = current_database()
              and pid <> pg_backend_pid()
              and wait_event_type = 'Lock'
          `.execute(database);
          expect(Number(result.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(expectedCount);
        });
      };

      // Order 1 (placement acquires browser_pool_hosts lock first):
      const ccB = await registerUnplacedSlot(2);
      const slotBeforeOrder1 = await database
        .selectFrom("browserPoolSlots")
        .selectAll()
        .where("computerId", "=", ccB.id)
        .executeTakeFirstOrThrow();
      expect(slotBeforeOrder1.hostId).toBeNull();

      let releaseBarrier1!: () => void;
      let barrier1Tx!: Promise<void>;
      const barrier1Held = new Promise<void>((resolve) => {
        barrier1Tx = database.transaction().execute(async (tx) => {
          await tx
            .selectFrom("browserPoolHosts")
            .select("id")
            .where("id", "=", hostId)
            .forNoKeyUpdate()
            .executeTakeFirstOrThrow();
          resolve();
          await new Promise<void>((done) => {
            releaseBarrier1 = done;
          });
        });
      });
      await barrier1Held;
      const placementPromise1 = h.cloudStore.desiredPoolSlots();
      await waitForLockWaiters(1);
      const deletePromise1 = h.cloudStore
        .operatorDeletePoolHost(hostId)
        .then(() => ({ ok: true as const }))
        .catch((error: unknown) => ({ ok: false as const, error }));
      await waitForLockWaiters(2);
      releaseBarrier1();

      const [, , deleteOutcome1] = await Promise.all([
        barrier1Tx,
        placementPromise1,
        deletePromise1,
      ]);
      const hostAfter1 = await database
        .selectFrom("browserPoolHosts")
        .selectAll()
        .where("id", "=", hostId)
        .executeTakeFirstOrThrow();
      const slotAfter1 = await database
        .selectFrom("browserPoolSlots")
        .selectAll()
        .where("computerId", "=", ccB.id)
        .executeTakeFirstOrThrow();
      // Placement won -> slot placed on active host AND operatorDeletePoolHost refused with conflict!
      expect(slotAfter1.hostId).toBe(hostId);
      expect(hostAfter1.state).toBe("active");
      expect(deleteOutcome1.ok).toBe(false);
      if (!deleteOutcome1.ok) {
        expect(String(deleteOutcome1.error)).toMatch(
          /still holds active or deleting browser slots/u,
        );
      }

      // Clean up ccB's slot so host is empty again for Order 2.
      await database
        .updateTable("browserPoolSlots")
        .set({ state: "deleted", phase: "deleted", tombstonedAt: fixture.now })
        .where("slotId", "=", slotAfter1.slotId)
        .execute();

      // Order 2 (operatorDeletePoolHost acquires browser_pool_hosts lock first):
      const ccC = await registerUnplacedSlot(3);
      let releaseBarrier2!: () => void;
      let barrier2Tx!: Promise<void>;
      const barrier2Held = new Promise<void>((resolve) => {
        barrier2Tx = database.transaction().execute(async (tx) => {
          await tx
            .selectFrom("browserPoolHosts")
            .select("id")
            .where("id", "=", hostId)
            .forNoKeyUpdate()
            .executeTakeFirstOrThrow();
          resolve();
          await new Promise<void>((done) => {
            releaseBarrier2 = done;
          });
        });
      });
      await barrier2Held;
      const deletePromise2 = h.cloudStore
        .operatorDeletePoolHost(hostId)
        .then(() => ({ ok: true as const }))
        .catch((error: unknown) => ({ ok: false as const, error }));
      await waitForLockWaiters(1);
      const placementPromise2 = h.cloudStore.desiredPoolSlots();
      await waitForLockWaiters(2);
      releaseBarrier2();

      const [, deleteOutcome2] = await Promise.all([barrier2Tx, deletePromise2, placementPromise2]);
      const hostAfter2 = await database
        .selectFrom("browserPoolHosts")
        .selectAll()
        .where("id", "=", hostId)
        .executeTakeFirstOrThrow();
      const slotAfter2 = await database
        .selectFrom("browserPoolSlots")
        .selectAll()
        .where("computerId", "=", ccC.id)
        .executeTakeFirstOrThrow();
      // Delete won -> host is deleted AND ccC's slot was NEVER placed on the deleted host!
      expect(deleteOutcome2.ok).toBe(true);
      expect(hostAfter2.state).toBe("deleted");
      expect(slotAfter2.hostId).not.toBe(hostId);
      const liveOnDeleted = await database
        .selectFrom("browserPoolSlots")
        .select("slotId")
        .where("hostId", "=", hostId)
        .where("tombstonedAt", "is", null)
        .execute();
      expect(liveOnDeleted).toEqual([]);
      const deletedHostView = (await h.getDesiredHosts()).find((row) => row.id === hostId);
      expect(deletedHostView?.liveSlotCount).toBe(0);
    } finally {
      await h.app.close();
    }
  });

  it("E3: reports preparing for both Home target and operator pool-slot-show during host replacement until re-created on the new generation", async () => {
    const h = await buildHarness("2");
    try {
      const { claimed, hostId, slot } = await h.setupPooledHomeAndHost("10.40.0.10");

      const gen1ControlKey = keyPairSpkiBase64().spki;
      const readyGen1 = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 1,
          revision: slot.revision,
          term: slot.term,
          phase: "ready",
          controlKey: gen1ControlKey,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(readyGen1.statusCode).toBe(200);

      const targetBefore = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(targetBefore.status).toBe("ready");
      expect(targetBefore.target?.agentUrl).toBe("http://10.40.0.10:7310");

      // Trigger pool-host-replace (gen 1 -> gen 2).
      await runCloudComputerOperator(h.cloudStore, ["pool-host-replace", hostId]);

      // Window 1: gen 1 replaced, gen 2 provisioning (not yet enrolled).
      const targetDuringProvisioning = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(targetDuringProvisioning).toEqual({ status: "preparing" });

      const slotDuringProvisioning = (await runCloudComputerOperator(h.cloudStore, [
        "pool-slot-show",
        slot.slotId,
      ])) as { phase: string; appliedHostGeneration: number | null };
      expect(slotDuringProvisioning.phase).toBe("preparing");
      expect(slotDuringProvisioning.appliedHostGeneration).toBe(1);

      // Window 2: gen 2 enrolled and ready at a new IP/keys, BEFORE slot is re-created on gen 2.
      const gen2 = await h.enrolAndReadyHost(hostId, "10.40.0.22");
      const targetBeforeSlotRecreate = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(targetBeforeSlotRecreate).toEqual({ status: "preparing" });

      const slotBeforeRecreate = (await runCloudComputerOperator(h.cloudStore, [
        "pool-slot-show",
        slot.slotId,
      ])) as { phase: string; appliedHostGeneration: number | null };
      expect(slotBeforeRecreate.phase).toBe("preparing");
      expect(slotBeforeRecreate.appliedHostGeneration).toBe(1);

      // Reconciler bumps term (1 -> 2) and reports slot ready on gen 2.
      const desiredGen2 = (await h.getDesiredSlots()).find(
        (entry) => entry.slotId === slot.slotId,
      )!;
      const bumped = BrowserPoolSlotBumpTermResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "POST",
              url: browserPoolSlotBumpTermPath(slot.slotId),
              headers: h.leaseHeaders,
              payload: { revision: desiredGen2.revision, expectedTerm: desiredGen2.term },
            })
          ).body,
        ),
      );
      expect(bumped.bumped).toBe(true);
      expect(bumped.term).toBe(2);

      const gen2ControlKey = keyPairSpkiBase64().spki;
      const readyGen2 = await h.app.inject({
        method: "POST",
        url: browserPoolSlotStatusPath(slot.slotId),
        headers: h.leaseHeaders,
        payload: {
          slotId: slot.slotId,
          hostGeneration: 2,
          revision: bumped.revision!,
          term: bumped.term!,
          phase: "ready",
          controlKey: gen2ControlKey,
          slotErased: false,
          profileErased: false,
          credentialsErased: false,
          lastError: null,
        },
      });
      expect(readyGen2.statusCode).toBe(200);

      const targetAfterGen2 = ManagedBrowserPoolTargetResponseSchema.parse(
        JSON.parse(
          (
            await h.app.inject({
              method: "GET",
              url: managedBrowserPoolTargetPath,
              headers: { authorization: `Bearer ${claimed.hostCredential}` },
            })
          ).body,
        ),
      );
      expect(targetAfterGen2).toEqual({
        status: "ready",
        target: {
          kind: "managed-pool",
          agentUrl: "http://10.40.0.22:7310",
          slotId: slot.slotId,
          term: 2,
          agentKey: gen2ControlKey,
          hostKey: gen2.hostKey.spki,
          relay: {
            host: "10.40.0.22",
            port: 7312,
            relayHostKey: gen2.relayKey.spki,
          },
        },
      });
      const slotAfterGen2 = (await runCloudComputerOperator(h.cloudStore, [
        "pool-slot-show",
        slot.slotId,
      ])) as { phase: string; appliedHostGeneration: number | null; appliedTerm: number | null };
      expect(slotAfterGen2.phase).toBe("ready");
      expect(slotAfterGen2.appliedHostGeneration).toBe(2);
      expect(slotAfterGen2.appliedTerm).toBe(2);
    } finally {
      await h.app.close();
    }
  });
});
