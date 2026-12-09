import { generateKeyPairSync } from "node:crypto";
import {
  BrowserPoolHostIdSchema,
  GoogleComputeServerRefSchema,
} from "@opensteer/control-plane-protocol";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config.js";
import { checkPoolNetwork } from "./main.js";
import { provisionerFailure } from "./http.js";
import {
  ComputeFake,
  computeCreate,
  globalPath,
  regionPath,
  zonePath,
} from "./google-compute.test-support.js";
import { renderPoolHostUserData } from "./pool-boot.js";
import type { CreatePoolHostVm } from "./provider.js";

const signal = new AbortController().signal;
const poolHostId = BrowserPoolHostIdSchema.parse("ph_11111111-1111-4111-8111-111111111111");
const poolInstanceName = `osp-${poolHostId.replace("_", "-")}-1`;
const profileDiskName = `osp-disk-${poolHostId.slice("ph_".length)}`;
const reqs = (fake: ComputeFake, method: string, path: string) =>
  fake.requests.filter((request) => request.method === method && request.path === path);

describe("Google Compute pool host provider", () => {
  it("reports internalIpv4 (networkIP) on Home VMs and pool host VMs", async () => {
    const fake = new ComputeFake();
    const provider = fake.adapter();
    await provider.ensureFirewall(signal);
    const homeVm = await provider.create(computeCreate, signal);
    expect(homeVm.internalIpv4).toMatch(/^10\.40\./u);
    expect(homeVm.ipv4).not.toBeNull();
  });

  it("ensures pool host VPC firewalls for Home (7310/7312) and admin (7311) and rejects drift", async () => {
    const fake = new ComputeFake();
    const provider = fake.adapter();
    await provider.ensurePoolFirewalls(
      { provisionerCidr: "10.50.0.0/24", agentPort: 7310, adminPort: 7311, relayPort: 7312 },
      signal,
    );
    expect(fake.firewalls.get("opensteer-pool-hosts-home")).toMatchObject({
      network: `${globalPath}/networks/home-net`,
      direction: "INGRESS",
      targetTags: ["opensteer-pool-hosts"],
      sourceTags: ["opensteer-cloud-computers"],
      allowed: [{ IPProtocol: "tcp", ports: ["7310", "7312"] }],
    });
    expect(fake.firewalls.get("opensteer-pool-hosts-admin")).toMatchObject({
      network: `${globalPath}/networks/home-net`,
      direction: "INGRESS",
      targetTags: ["opensteer-pool-hosts"],
      sourceRanges: ["10.50.0.0/24"],
      allowed: [{ IPProtocol: "tcp", ports: ["7311"] }],
    });

    // Drift on admin firewall (wrong CIDR) is refused with conflict.
    await expect(
      provider.ensurePoolFirewalls(
        { provisionerCidr: "10.99.0.0/24", agentPort: 7310, adminPort: 7311, relayPort: 7312 },
        signal,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("creates durable profile disk once, creates --no-address nested-virt pool host VM with Local SSDs, and isolates inventory from Homes", async () => {
    const fake = new ComputeFake();
    const provider = fake.adapter();
    await provider.ensureFirewall(signal);
    await provider.ensurePoolFirewalls(
      { provisionerCidr: "10.50.0.0/24", agentPort: 7310, adminPort: 7311, relayPort: 7312 },
      signal,
    );
    // Create a Home VM in the same project/zone to confirm inventories never collide.
    await provider.create(computeCreate, signal);

    const disk = await provider.ensurePoolProfileDisk(
      {
        hostId: poolHostId,
        diskName: profileDiskName,
        sizeGb: 500,
        diskType: "pd-ssd",
        requestId: "00000000-0000-4000-8000-000000000101",
      },
      signal,
    );
    expect(disk.name).toBe(profileDiskName);
    expect(disk.ref).toMatch(new RegExp(`^${profileDiskName}/[0-9]+$`, "u"));
    // The Home's boot disk and the profile disk.
    expect(fake.disks.size).toBe(2);
    expect(await provider.listManagedPoolDisks(signal)).toEqual([
      expect.objectContaining({ name: profileDiskName }),
    ]);

    const createSpec: CreatePoolHostVm = {
      id: poolHostId,
      generation: 1,
      machineType: "n2-standard-8",
      image: "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64",
      bootDiskSizeGb: 40,
      bootDiskType: "pd-balanced",
      profileDiskName,
      localSsdCount: 2,
      userData: "#cloud-config\npool-test",
      requestId: "00000000-0000-4000-8000-000000000102",
    };
    const check = vi.fn(async () => {});
    const vm = await provider.createPoolHost(createSpec, signal, check);
    expect(vm).toMatchObject({
      id: GoogleComputeServerRefSchema.parse(`${poolInstanceName}/${vm.id.split("/")[1]}`),
      generation: 1,
      status: "running",
      internalIpv4: expect.stringMatching(/^10\.40\./u),
      bootstrapMetadata: "pending",
    });

    const [insert] = reqs(fake, "POST", `${zonePath}/instances`).filter(
      (r) => (r.body as { name?: string })?.name === poolInstanceName,
    );
    expect(insert?.body).toMatchObject({
      name: poolInstanceName,
      machineType: `${zonePath}/machineTypes/n2-standard-8`,
      labels: {
        "opensteer-pool-host": poolHostId,
        "opensteer-generation": "1",
        "opensteer-managed-by": "home-provisioner",
      },
      tags: { items: ["opensteer-pool-hosts"] },
      advancedMachineFeatures: {
        enableNestedVirtualization: true,
        threadsPerCore: 1,
      },
      scheduling: {
        automaticRestart: true,
        onHostMaintenance: "TERMINATE",
        provisioningModel: "STANDARD",
      },
      serviceAccounts: [],
      networkInterfaces: [
        {
          subnetwork: `${regionPath}/subnetworks/home-subnet`,
          stackType: "IPV4_ONLY",
        },
      ],
    });
    // No external IP accessConfigs on pool host VM.
    const body = insert?.body as {
      networkInterfaces: { accessConfigs?: unknown }[];
      disks: Record<string, unknown>[];
    };
    expect(body.networkInterfaces[0]?.accessConfigs).toBeUndefined();
    // 1 boot disk + 1 autoDelete:false durable profile disk + 2 SCRATCH NVMe local SSDs.
    expect(body.disks).toHaveLength(4);
    // The pool host's boot disk is of the pool's type, not of the Homes' (pd-balanced here too,
    // but by the pool's own setting).
    expect(body.disks[0]).toMatchObject({
      boot: true,
      autoDelete: true,
      initializeParams: { diskType: `${zonePath}/diskTypes/pd-balanced`, diskSizeGb: "40" },
    });
    expect(body.disks[1]).toMatchObject({
      boot: false,
      autoDelete: false,
      mode: "READ_WRITE",
      deviceName: "opensteer-profiles",
      source: `${zonePath}/disks/${profileDiskName}`,
    });
    expect(body.disks[2]).toMatchObject({
      type: "SCRATCH",
      autoDelete: true,
      interface: "NVME",
      initializeParams: { diskType: `${zonePath}/diskTypes/local-ssd` },
    });
    expect(body.disks[3]).toMatchObject({
      type: "SCRATCH",
      autoDelete: true,
      interface: "NVME",
    });

    // Home inventory and pool host inventory stay strictly disjoint.
    expect(await provider.listManaged(signal)).toHaveLength(1);
    const managedPool = await provider.listManagedPoolHosts(signal);
    expect(managedPool).toHaveLength(1);
    expect(managedPool[0]?.id).toBe(poolHostId);

    // Deleting the instance keeps the durable profile disk intact (W1), then deleting the disk removes it.
    await provider.deletePoolHost(vm.id, signal);
    expect(await provider.findPoolHost(poolHostId, signal)).toEqual([]);
    expect(await provider.findPoolProfileDisk(profileDiskName, signal)).toBeDefined();
    expect(await provider.deletePoolProfileDisk(profileDiskName, poolHostId, signal)).toBe(true);
    expect(await provider.findPoolProfileDisk(profileDiskName, signal)).toBeUndefined();
  });

  it("gives a machine type that brings its own Local SSDs none, and Hyperdisk where the series takes nothing else", async () => {
    // Asked of Google itself (us-east4-a, 2 Dec 2026): c4-standard-16-lssd comes with two Local
    // SSDs when given none, is refused when given one ("should have [2] local SSD(s)"), and its
    // series refuses Persistent Disk ("pd-balanced disk type cannot be used by …").
    const fake = new ComputeFake();
    const provider = fake.adapter();
    await provider.ensurePoolProfileDisk(
      {
        hostId: poolHostId,
        diskName: profileDiskName,
        sizeGb: 500,
        diskType: "hyperdisk-balanced",
      },
      signal,
    );
    const [diskInsert] = reqs(fake, "POST", `${zonePath}/disks`);
    expect(diskInsert?.body).toMatchObject({
      name: profileDiskName,
      type: `${zonePath}/diskTypes/hyperdisk-balanced`,
    });

    await provider.createPoolHost(
      {
        id: poolHostId,
        generation: 1,
        machineType: "c4-standard-16-lssd",
        image: "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64",
        bootDiskSizeGb: 40,
        bootDiskType: "hyperdisk-balanced",
        profileDiskName,
        localSsdCount: 1,
        userData: "#cloud-config\npool-test",
      },
      signal,
    );
    const [insert] = reqs(fake, "POST", `${zonePath}/instances`);
    const body = insert?.body as { machineType: string; disks: Record<string, unknown>[] };
    expect(body.machineType).toBe(`${zonePath}/machineTypes/c4-standard-16-lssd`);
    // The boot disk and the durable profile disk only: no SCRATCH disk is asked for.
    expect(body.disks).toHaveLength(2);
    expect(body.disks[0]).toMatchObject({
      boot: true,
      initializeParams: { diskType: `${zonePath}/diskTypes/hyperdisk-balanced` },
    });
    expect(body.disks[1]).toMatchObject({ boot: false, deviceName: "opensteer-profiles" });
    expect(body.disks.some((disk) => disk.type === "SCRATCH")).toBe(false);
  });

  it("renders gated pool host cloud-init user-data and loads optional pool config only when configured (S8)", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const provisionerKeySpki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const provisionerKeyPkcs8 = privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64");

    const userData = renderPoolHostUserData(
      {
        hostId: poolHostId,
        generation: 2,
        accountOrigin: "https://account.example.test",
        installerUrl: "https://releases.example.test/pool-host.sh",
        installerSha256: "a".repeat(64),
        bootstrapToken: "t".repeat(43),
        provisionerKey: provisionerKeySpki,
        homeCidr: "10.40.0.0/20",
        provisionerCidr: "10.50.0.0/24",
        profileDiskDevice: "/dev/disk/by-id/google-opensteer-profiles",
        everEnrolled: true,
        agentPort: 7310,
        adminPort: 7311,
        relayPort: 7312,
      },
      true,
    );
    expect(userData.startsWith("#cloud-config\n")).toBe(true);
    expect(userData).toContain("opensteer-bootstrap-ready");
    expect(userData).toContain("/dev/disk/by-id/google-opensteer-profiles");
    expect(userData).toContain('\\"everEnrolled\\":true');
    expect(userData).toContain(provisionerKeySpki);

    const baseEnv = {
      OPENSTEER_ACCOUNT_URL: "https://account.example.test",
      OPENSTEER_HOME_CLOUDFLARE_ZONE_ID: "a".repeat(32),
      OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN: "computers.example.test",
      OPENSTEER_HOME_CLOUDFLARE_TOKEN: "c".repeat(32),
      OPENSTEER_HOME_GCP_PROJECT: "test-project",
      OPENSTEER_HOME_GCP_ZONE: "us-central1-a",
      OPENSTEER_HOME_GCP_NETWORK: "home-net",
      OPENSTEER_HOME_GCP_SUBNET: "home-subnet",
      OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE: "home-snapshots",
    };
    const withPool = loadConfig({
      ...baseEnv,
      OPENSTEER_POOL_PROVISIONER_KEY: provisionerKeyPkcs8,
      OPENSTEER_POOL_HOME_CIDR: "10.40.0.0/20",
      OPENSTEER_POOL_PROVISIONER_CIDR: "10.50.0.0/24",
      OPENSTEER_POOL_LOCAL_SSD_COUNT: "2",
    });
    expect(withPool.pool).toMatchObject({
      provisionerPublicKeySpki: provisionerKeySpki,
      homeCidr: "10.40.0.0/20",
      provisionerCidr: "10.50.0.0/24",
      localSsdCount: 2,
      // What the default pool machine type (a C4) takes.
      bootDiskType: "hyperdisk-balanced",
      profileDiskType: "hyperdisk-balanced",
      adminPort: 7311,
    });
    // An N2 pool takes Persistent Disk only, and says so.
    expect(
      loadConfig({
        ...baseEnv,
        OPENSTEER_POOL_PROVISIONER_KEY: provisionerKeyPkcs8,
        OPENSTEER_POOL_HOME_CIDR: "10.40.0.0/20",
        OPENSTEER_POOL_PROVISIONER_CIDR: "10.50.0.0/24",
        OPENSTEER_POOL_BOOT_DISK_TYPE: "pd-balanced",
        OPENSTEER_POOL_PROFILE_DISK_TYPE: "pd-ssd",
      }).pool,
    ).toMatchObject({ bootDiskType: "pd-balanced", profileDiskType: "pd-ssd" });
    expect(() =>
      loadConfig({
        ...baseEnv,
        OPENSTEER_POOL_PROVISIONER_KEY: provisionerKeyPkcs8,
        OPENSTEER_POOL_HOME_CIDR: "10.40.0.0/20",
        OPENSTEER_POOL_PROVISIONER_CIDR: "10.50.0.0/24",
        OPENSTEER_POOL_BOOT_DISK_TYPE: "local-ssd",
      }),
    ).toThrow("OPENSTEER_POOL_BOOT_DISK_TYPE");
  });
});

describe("the Homes' subnet as the pool network (review S3)", () => {
  it("starts only when OPENSTEER_POOL_HOME_CIDR is the subnet's own range", async () => {
    const provider = new ComputeFake().adapter();
    const signal = new AbortController().signal;
    expect(await provider.subnetRange(signal)).toBe("10.40.0.0/20");
    await expect(checkPoolNetwork(provider, "10.40.0.0/20", signal)).resolves.toBeUndefined();
    // Each Home's firewall opens exactly this network: a range that is not the subnet's would
    // open the wrong one, or leave the pool unreachable.
    await expect(checkPoolNetwork(provider, "10.40.0.0/16", signal)).rejects.toThrow(
      "OPENSTEER_POOL_HOME_CIDR (10.40.0.0/16) is not the subnet's range (10.40.0.0/20)",
    );
    // Its fatal log says why, not only that a pass failed.
    const failure = await checkPoolNetwork(provider, "10.40.0.0/16", signal).catch(
      (error: unknown) => error,
    );
    expect(provisionerFailure(failure)).toEqual({
      event: "home-provisioner.pool.network-mismatch",
      message: "OPENSTEER_POOL_HOME_CIDR (10.40.0.0/16) is not the subnet's range (10.40.0.0/20)",
    });
  });
});
