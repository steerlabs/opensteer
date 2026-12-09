import { GoogleComputeServerRefSchema } from "@opensteer/control-plane-protocol";
import { expect, it, vi } from "vitest";
import { GoogleCompute } from "./google-compute.js";
import {
  addressName,
  ComputeFake,
  computeComputerId,
  computeCreate,
  computeInstanceId,
  computeInstanceName,
  computeIpv4,
  computeIpv6,
  globalPath,
  regionPath,
  snapshotSchedulePath,
  zonePath,
} from "./google-compute.test-support.js";
import { ProviderOutcomeUnknown, ProviderWriteRejected } from "./http.js";

const signal = new AbortController().signal;
const ref = GoogleComputeServerRefSchema.parse(`${computeInstanceName}/${computeInstanceId}`);
const reqs = (fake: ComputeFake, method: string, path: string) =>
  fake.requests.filter((request) => request.method === method && request.path === path);

it("creates a Shielded VM once, with the exact instance ID, one address, and gated user data", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  expect(await provider.ensureFirewall(signal)).toBe(1);
  const check = vi.fn(async () => {
    expect(fake.requests.filter(({ method }) => method === "POST")).toHaveLength(
      check.mock.calls.length,
    );
  });
  const vm = await provider.create(computeCreate, signal, check);
  expect(vm).toMatchObject({
    id: ref,
    generation: 3,
    status: "running",
    ipv4: computeIpv4,
    ipv6: null,
  });
  expect(await provider.create(computeCreate, signal, check)).toEqual(vm);
  // Address insert, its setLabels and the instance insert: each write is checked first.
  expect(check).toHaveBeenCalledTimes(3);
  const [insert] = reqs(fake, "POST", `${zonePath}/instances`);
  expect(insert?.query.get("requestId")).toBe(computeCreate.requestId);
  expect(insert?.body).toEqual({
    name: computeInstanceName,
    machineType: `${zonePath}/machineTypes/e2-medium`,
    labels: {
      "opensteer-cloud-computer": computeComputerId,
      "opensteer-generation": "3",
      "opensteer-managed-by": "home-provisioner",
    },
    tags: { items: ["opensteer-cloud-computers"] },
    shieldedInstanceConfig: {
      enableSecureBoot: true,
      enableVtpm: true,
      enableIntegrityMonitoring: true,
    },
    scheduling: {
      automaticRestart: true,
      onHostMaintenance: "MIGRATE",
      provisioningModel: "STANDARD",
    },
    serviceAccounts: [],
    metadata: {
      items: [
        { key: "enable-oslogin", value: "TRUE" },
        { key: "block-project-ssh-keys", value: "TRUE" },
        { key: "disable-legacy-endpoints", value: "TRUE" },
        { key: "serial-port-enable", value: "FALSE" },
        { key: "user-data", value: computeCreate.userData },
      ],
    },
    disks: [
      {
        boot: true,
        autoDelete: true,
        initializeParams: {
          sourceImage: computeCreate.image,
          diskType: `${zonePath}/diskTypes/pd-balanced`,
          diskSizeGb: "30",
          resourcePolicies: [snapshotSchedulePath],
        },
      },
    ],
    networkInterfaces: [
      {
        subnetwork: `${regionPath}/subnetworks/home-subnet`,
        stackType: "IPV4_ONLY",
        accessConfigs: [
          {
            type: "ONE_TO_ONE_NAT",
            name: "External NAT",
            natIP: computeIpv4,
            networkTier: "PREMIUM",
          },
        ],
      },
    ],
  });
  // The address's setLabels is one more operation to wait for.
  expect(fake.waitCalls).toEqual([1000, 1000, 1000, 1000, 1000]);
  expect(fake.addresses.size).toBe(1);
});

it("replays a Compute request ID before name checks and models intermediate instance states", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  const created = await provider.create(computeCreate, signal);
  const [insert] = reqs(fake, "POST", `${zonePath}/instances`);
  const requestId = insert!.query.get("requestId")!;
  const response = await fake.fetch(
    new URL(`https://compute.test/compute/v1/${zonePath}/instances?requestId=${requestId}`),
    { method: "POST", headers: insert!.headers, body: JSON.stringify(insert!.body) },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(fake.started.get(requestId));
  expect(fake.instances.size).toBe(1);
  const reused = await fake.fetch(
    new URL(`https://compute.test/compute/v1/${regionPath}/addresses?requestId=${requestId}`),
    {
      method: "POST",
      headers: insert!.headers,
      body: JSON.stringify({ name: "another-address", addressType: "EXTERNAL" }),
    },
  );
  expect(reused.status).toBe(400);
  expect(fake.addresses.size).toBe(1);
  await provider.powerOff(created.id, signal);
  await provider.powerOn(created.id, signal);
  expect(fake.instanceStates).toEqual(
    ["PROVISIONING", "STAGING", "RUNNING", "STOPPING", "TERMINATED", "STAGING", "RUNNING"].map(
      (status) => ({ name: computeInstanceName, status }),
    ),
  );
});

it("finds a VM after a lost response and does not submit another insert", async () => {
  const fake = new ComputeFake();
  fake.nextInsert = "lost";
  const provider = fake.adapter();
  await expect(provider.create(computeCreate, signal)).rejects.toBeInstanceOf(
    ProviderOutcomeUnknown,
  );
  expect(await provider.find(computeComputerId, signal, { generation: 3 })).toEqual([
    expect.objectContaining({ id: ref }),
  ]);
  expect(await provider.create(computeCreate, signal)).toMatchObject({ id: ref });
  expect(reqs(fake, "POST", `${zonePath}/instances`)).toHaveLength(1);
});

it.each([
  ["failure", 400],
  ["quota", 403],
] as const)("surfaces a definitive %s rejection", async (failure, status) => {
  const fake = new ComputeFake();
  fake.nextInsert = failure;
  const provider = fake.adapter();
  await expect(provider.create(computeCreate, signal)).rejects.toEqual(
    expect.objectContaining<Partial<ProviderWriteRejected>>({
      original: expect.objectContaining({ status }),
    }),
  );
  expect(fake.instances.size).toBe(0);
  expect(reqs(fake, "POST", `${zonePath}/instances`)).toHaveLength(1);
});

it("reports an unobserved operation as unknown", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  await provider.create(computeCreate, signal);
  const check = vi.fn(async () => {});
  fake.keepOperationsRunning = true;
  await expect(provider.powerOff(ref, signal, check)).rejects.toBeInstanceOf(
    ProviderOutcomeUnknown,
  );
  expect(check).toHaveBeenCalledOnce();
  fake.keepOperationsRunning = false;
  // A restarted provisioner sends the same stop under the same id; Compute answers with the
  // original operation, so there is still exactly one stop.
  await fake.adapter().powerOff(ref, signal, check);
  expect(await provider.describe(ref, signal)).toMatchObject({ status: "off" });
  expect(check).toHaveBeenCalledTimes(2);
  const stops = reqs(fake, "POST", `${zonePath}/instances/${computeInstanceName}/stop`);
  expect(stops).toHaveLength(2);
  expect(new Set(stops.map(({ query }) => query.get("requestId"))).size).toBe(1);
  expect(
    [...fake.operations.values()].filter(({ operation }) => operation.operationType === "stop"),
  ).toHaveLength(1);
  expect(reqs(fake, "GET", `${zonePath}/operations`)).toEqual([]);
});

it("pages Compute inventories without filters and selects journal operations locally", async () => {
  const fake = new ComputeFake();
  fake.pageSize = 1;
  fake.nextInsert = "late";
  const provider = fake.adapter();
  await expect(provider.create(computeCreate, signal)).rejects.toBeInstanceOf(
    ProviderOutcomeUnknown,
  );
  expect(await provider.listManaged(signal)).toEqual([
    {
      id: computeComputerId,
      server: expect.objectContaining({ status: "transitioning" }),
    },
  ]);
  expect(await provider.listManagedAddresses(signal)).toEqual([
    { id: computeComputerId, generation: 3 },
  ]);
  const write = {
    kind: "create" as const,
    token: computeCreate.requestId!,
    generation: 3,
    dispatched: true,
  };
  expect(await provider.canRecoverWrite(write, signal)).toBe(false);
  expect(await provider.canRecoverWrite({ ...write, token: "unrelated" }, signal)).toBe(true);
  const lists = fake.requests.filter(
    ({ method, path }) => method === "GET" && /\/(addresses|instances|operations)$/u.test(path),
  );
  expect(lists.map(({ path }) => path)).toEqual(
    expect.arrayContaining([
      `${zonePath}/instances`,
      `${zonePath}/operations`,
      `${regionPath}/addresses`,
    ]),
  );
  expect(lists.every(({ query }) => !query.has("filter"))).toBe(true);
  expect(lists.some(({ query }) => query.has("pageToken"))).toBe(true);
});

it("reads only recent operations, newest first, to recover a dispatched write", async () => {
  const fake = new ComputeFake();
  fake.nextInsert = "late";
  const provider = fake.adapter();
  await expect(provider.create(computeCreate, signal)).rejects.toBeInstanceOf(
    ProviderOutcomeUnknown,
  );
  for (let day = 0; day < 250; day++)
    fake.addPastOperation(new Date(Date.UTC(2026, 0, 1) + day * 60_000).toISOString());
  const write = {
    kind: "create" as const,
    token: computeCreate.requestId!,
    generation: 3,
    dispatched: true,
    recoverAfter: new Date().toISOString(),
  };
  expect(await provider.canRecoverWrite(write, signal)).toBe(false);
  const lists = reqs(fake, "GET", `${zonePath}/operations`);
  expect(lists).toHaveLength(1);
  expect(lists[0]?.query.get("orderBy")).toBe("creationTimestamp desc");
  expect(lists[0]?.query.get("fields")).toContain("clientOperationId");
});

it("paginates and preserves distinct VMs for the same generation and refuses wrong identifiers", async () => {
  const fake = new ComputeFake();
  fake.pageSize = 1;
  const provider = fake.adapter();
  await provider.create(computeCreate, signal);
  const base = fake.instances.get(computeInstanceName)!;
  fake.instances.set("duplicate-instance", {
    ...base,
    labels: { ...base.labels },
    name: "duplicate-instance",
    id: "18446744073709551613",
  });
  fake.instances.set("duplicate-page-entry", { ...base });
  fake.instances.set("unmanaged-instance", {
    ...base,
    name: "unmanaged-instance",
    id: "10",
    labels: {},
  });
  expect(
    (await provider.find(computeComputerId, signal, { generation: 3 })).map(({ id }) => id),
  ).toEqual([ref, "duplicate-instance/18446744073709551613"]);
  expect(await provider.listManaged(signal)).toHaveLength(2);
  expect(
    reqs(fake, "GET", `${zonePath}/instances`).some(({ query }) => query.get("pageToken") === "2"),
  ).toBe(true);
  expect(
    await provider.describe(GoogleComputeServerRefSchema.parse(`${computeInstanceName}/9`), signal),
  ).toBeUndefined();
  expect(await provider.describe(ref, signal, 4)).toMatchObject({ generation: 3 });
  base.labels["opensteer-generation"] = "4";
  expect(await provider.find(computeComputerId, signal, { generation: 3 })).toEqual([
    expect.objectContaining({ id: ref, generation: 4 }),
    expect.objectContaining({ generation: 3 }),
  ]);
});

it("preserves each machine's own address through stop, start, and replacement", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  const vm = await provider.create(computeCreate, signal);
  await provider.powerOff(vm.id, signal);
  expect(await provider.describe(vm.id, signal)).toMatchObject({
    ipv4: computeIpv4,
    status: "off",
  });
  await provider.powerOn(vm.id, signal);
  expect(await provider.describe(vm.id, signal)).toMatchObject({
    ipv4: computeIpv4,
    status: "running",
  });
  await provider.powerOff(vm.id, signal);
  const replacement = await provider.create(
    { ...computeCreate, generation: 4, requestId: "00000000-0000-4000-8000-000000000011" },
    signal,
  );
  expect(replacement).toMatchObject({ ipv4: "192.0.2.22", status: "running" });
  expect(await provider.describe(vm.id, signal)).toMatchObject({
    ipv4: computeIpv4,
    status: "off",
  });
  expect(await provider.listManagedAddresses(signal)).toEqual([
    { id: computeComputerId, generation: 3 },
    { id: computeComputerId, generation: 4 },
  ]);
  expect(await provider.releaseAddress({ id: computeComputerId, generation: 3 }, signal)).toBe(
    false,
  );
  await provider.delete(vm.id, signal);
  expect(await provider.releaseAddress({ id: computeComputerId, generation: 3 }, signal)).toBe(
    true,
  );
  expect(await provider.listManagedAddresses(signal)).toEqual([
    { id: computeComputerId, generation: 4 },
  ]);
  expect(await provider.describe(replacement.id, signal)).toMatchObject({ ipv4: "192.0.2.22" });
  await provider.delete(replacement.id, signal);
  expect(await provider.describe(replacement.id, signal)).toBeUndefined();
  expect(await provider.releaseAddress({ id: computeComputerId, generation: 4 }, signal)).toBe(
    true,
  );
  expect(await provider.listManagedAddresses(signal)).toEqual([]);
  expect(reqs(fake, "POST", `${regionPath}/addresses`)).toHaveLength(2);
  expect(reqs(fake, "DELETE", `${regionPath}/addresses/${addressName}`)).toHaveLength(1);
});

it("installs a scoped 80/443 rule per address family and verifies the instance tag", async () => {
  const fake = new ComputeFake();
  fake.dualStack = true;
  const provider = fake.adapter();
  const check = vi.fn(async () => {});
  await provider.ensureFirewall(signal, check);
  await provider.ensureFirewall(signal, check);
  expect(check).toHaveBeenCalledTimes(2);
  const rules = reqs(fake, "POST", `${globalPath}/firewalls`);
  expect(rules.map(({ body }) => body)).toEqual(
    ["0.0.0.0/0", "::/0"].map((range) => ({
      name: expect.stringMatching(/^opensteer-cloud-computers-v[46]$/u),
      description: "Managed by the Opensteer Home provisioner",
      network: `${globalPath}/networks/home-net`,
      direction: "INGRESS",
      priority: 1000,
      targetTags: ["opensteer-cloud-computers"],
      sourceRanges: [range],
      allowed: [{ IPProtocol: "tcp", ports: ["80", "443"] }],
    })),
  );
  const vm = await provider.create(computeCreate, signal);
  expect(vm.ipv6).toBe(computeIpv6);
  const instance = fake.instances.get(computeInstanceName)!;
  instance.tags.items = ["another-tag"];
  const untagged = (await provider.describe(vm.id, signal))!;
  expect(await provider.ensureFirewallAttached(untagged, 1, signal)).toBe(true);
  expect(instance.tags.items).toEqual(["another-tag", "opensteer-cloud-computers"]);
});

it("opens the metadata gate after the bootstrap clock starts, then scrubs only its own keys", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  await provider.create(computeCreate, signal);
  expect(await provider.updateBootstrap(ref, false, signal)).toBe(true);
  expect(await provider.updateBootstrap(ref, false, signal)).toBe(true);
  const instance = fake.instances.get(computeInstanceName)!;
  expect(instance.metadata.items).toContainEqual({ key: "opensteer-bootstrap-ready", value: "1" });
  expect(instance.metadata.items).toContainEqual({
    key: "user-data",
    value: computeCreate.userData,
  });
  instance.metadata.items.push({ key: "unrelated", value: "keep" });
  expect(await provider.updateBootstrap(ref, true, signal)).toBe(true);
  expect(instance.metadata.items).toEqual([
    { key: "enable-oslogin", value: "TRUE" },
    { key: "block-project-ssh-keys", value: "TRUE" },
    { key: "disable-legacy-endpoints", value: "TRUE" },
    { key: "serial-port-enable", value: "FALSE" },
    { key: "unrelated", value: "keep" },
  ]);
  expect(await provider.updateBootstrap(ref, true, signal)).toBe(true);
  const writes = reqs(fake, "POST", `${zonePath}/instances/${computeInstanceName}/setMetadata`);
  expect(writes).toHaveLength(2);
  expect(writes[1]?.body).toMatchObject({ fingerprint: "changed" });
});

it("caches, refreshes, and discards a refused metadata token without replay", async () => {
  let now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const fake = new ComputeFake();
  const provider = fake.adapter();
  await provider.listManaged(signal);
  await provider.listManaged(signal);
  expect(fake.metadataCalls).toBe(1);
  now += 51_000;
  fake.token = "new-access-token";
  await provider.listManaged(signal);
  expect(fake.metadataCalls).toBe(2);
  fake.rejectComputeToken = true;
  // A refused GET observed nothing (http.ts): its 401 is inside the ObservationFailed.
  await expect(provider.listManaged(signal)).rejects.toMatchObject({ cause: { status: 401 } });
  expect(fake.metadataCalls).toBe(2);
  fake.rejectComputeToken = false;
  await provider.listManaged(signal);
  expect(fake.metadataCalls).toBe(3);
  fake.rejectMetadata = true;
  now += 51_000;
  await expect(provider.listManaged(signal)).rejects.toMatchObject({
    service: "Google metadata",
    status: 403,
  });
});

it("takes an ADC client from local test composition without looking for machine credentials", async () => {
  const fake = new ComputeFake();
  const adc = { getAccessToken: vi.fn(async () => fake.token) };
  const provider = new GoogleCompute({
    project: "test-project",
    zone: "us-central1-a",
    network: "home-net",
    subnet: "home-subnet",
    diskType: "pd-balanced",
    diskSizeGb: 30,
    snapshotSchedule: "home-snapshots",
    timeoutMs: 2000,
    actionTimeoutMs: 5000,
    baseUrl: new URL("https://compute.test/compute/v1/"),
    fetch: fake.fetch,
    accessToken: adc,
  });
  expect(await provider.listManaged(signal)).toEqual([]);
  expect(adc.getAccessToken).toHaveBeenCalledWith(signal);
  expect(fake.metadataCalls).toBe(0);
});

it("refuses a Google server reference whose instance id overflows", () => {
  expect(
    GoogleComputeServerRefSchema.safeParse(`${computeInstanceName}/18446744073709551616`).success,
  ).toBe(false);
});

it("labels its own unlabelled reservation, since Compute keeps no labels from addresses.insert", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  await provider.ensureFirewall(signal);
  await provider.create(computeCreate, signal);
  const [insert] = reqs(fake, "POST", `${regionPath}/addresses`);
  expect(insert?.body).not.toHaveProperty("ipVersion");
  expect(reqs(fake, "POST", `${regionPath}/addresses/${addressName}/setLabels`)).toHaveLength(1);
  expect(fake.addresses.get(addressName)?.labels).toEqual({
    "opensteer-cloud-computer": computeComputerId,
    "opensteer-generation": "3",
    "opensteer-managed-by": "home-provisioner",
  });
});

it("adopts an unlabelled address only when it is this generation's, reserved, unused and bare", async () => {
  const seeded = (entry: Record<string, unknown>) => {
    const fake = new ComputeFake();
    fake.addresses.set(addressName, {
      name: addressName,
      address: "192.0.2.99",
      labels: {},
      labelFingerprint: "fp-seeded",
      ...entry,
    } as never);
    return fake;
  };
  // Left by a pass that reserved the address and stopped before labelling it.
  const leftover = seeded({});
  const adopter = leftover.adapter();
  await adopter.ensureFirewall(signal);
  expect(await adopter.create(computeCreate, signal)).toMatchObject({ ipv4: "192.0.2.99" });
  expect(reqs(leftover, "POST", `${regionPath}/addresses`)).toHaveLength(0);
  expect(leftover.addresses.get(addressName)?.labels["opensteer-cloud-computer"]).toBe(
    computeComputerId,
  );

  for (const [why, fake] of [
    ["foreign labels", seeded({ labels: { team: "someone-else" } })],
    ["no label fingerprint", seeded({ labelFingerprint: undefined })],
  ] as const) {
    const provider = fake.adapter();
    await provider.ensureFirewall(signal);
    await expect(provider.create(computeCreate, signal), why).rejects.toThrow();
    expect(
      reqs(fake, "POST", `${regionPath}/addresses/${addressName}/setLabels`),
      why,
    ).toHaveLength(0);
    expect(reqs(fake, "POST", `${zonePath}/instances`), why).toHaveLength(0);
  }
});

it("refuses to start without its snapshot schedule and says what to create", async () => {
  const fake = new ComputeFake();
  await expect(fake.adapter().verifySnapshotSchedule(signal)).resolves.toBeUndefined();
  fake.resourcePolicies.clear();
  await expect(fake.adapter().verifySnapshotSchedule(signal)).rejects.toThrow(
    /home-snapshots does not exist: create it with `gcloud compute resource-policies create snapshot-schedule`.*OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE/u,
  );
});

it("refuses to start, naming the permission, when its role cannot list snapshots", async () => {
  const fake = new ComputeFake();
  fake.refuseMatch = (method, path) => method === "GET" && path.endsWith("/global/snapshots");
  await expect(fake.adapter().verifySnapshotSchedule(signal)).rejects.toThrow(
    /add compute\.snapshots\.list/u,
  );
  const [probe] = reqs(fake, "GET", `${globalPath}/snapshots`);
  expect(probe?.query.get("maxResults")).toBe("1");
});

it("leaves a boot disk that has another snapshot schedule, but not one with only a consistency group", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  await provider.create(computeCreate, signal);
  const bootDisk = fake.disks.get(computeInstanceName)!;
  const older = `${regionPath}/resourcePolicies/home-snapshots-1`;
  const group = `${regionPath}/resourcePolicies/replication`;
  fake.resourcePolicies.set(older, { name: "home-snapshots-1", snapshotSchedulePolicy: {} });
  fake.resourcePolicies.set(group, { name: "replication", diskConsistencyGroupPolicy: {} });
  const attach = () =>
    reqs(fake, "POST", `${zonePath}/disks/${computeInstanceName}/addResourcePolicies`);
  // A Home made while the setting named an older schedule keeps it.
  bootDisk.resourcePolicies = [`https://www.googleapis.com/compute/v1/${older}`];
  await fake.adapter().ensureSnapshotSchedule(ref, signal);
  expect(attach()).toHaveLength(0);
  expect(bootDisk.resourcePolicies).toHaveLength(1);
  bootDisk.resourcePolicies = [`https://www.googleapis.com/compute/v1/${group}`];
  await fake.adapter().ensureSnapshotSchedule(ref, signal);
  expect(attach()).toHaveLength(1);
  expect(bootDisk.resourcePolicies).toHaveLength(2);
});

it("lists every disk named after a Cloud Computer and deletes only one no instance uses", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  await provider.create(computeCreate, signal);
  const restored = `${computeInstanceName}-r202612091530`;
  const attached = `${computeInstanceName}-r202612091600`;
  const other = "os-cc-00000000-0000-4000-8000-000000000002-3-r202612091530";
  fake.addDisk(restored);
  fake.addDisk(attached, { attachedTo: "debug-vm" });
  fake.addDisk(other);
  fake.addDisk(`${computeInstanceName}-r1`, {
    labels: {
      "opensteer-pool-host": "ph_11111111-1111-4111-8111-111111111111",
      "opensteer-managed-by": "home-provisioner",
    },
  });
  fake.addDisk("data-disk");
  expect(await provider.listManagedDisks(signal)).toEqual([
    { id: computeComputerId, name: computeInstanceName },
    { id: computeComputerId, name: restored },
    { id: computeComputerId, name: attached },
    { id: "cc_00000000-0000-4000-8000-000000000002", name: other },
  ]);
  const check = vi.fn(async () => {});
  expect(await provider.deleteDisk({ id: computeComputerId, name: restored }, signal, check)).toBe(
    true,
  );
  expect(check).toHaveBeenCalledOnce();
  expect(fake.disks.has(restored)).toBe(false);
  // In use, by its Home or by any other machine: left alone.
  for (const name of [computeInstanceName, attached])
    expect(await provider.deleteDisk({ id: computeComputerId, name }, signal, check)).toBe(false);
  await expect(provider.deleteDisk({ id: computeComputerId, name: other }, signal)).rejects.toThrow(
    "belongs to a different Cloud Computer",
  );
  await expect(
    provider.deleteDisk({ id: computeComputerId, name: `${computeInstanceName}-r1` }, signal),
  ).rejects.toThrow("belongs to a different Cloud Computer");
  expect(
    fake.requests.filter(({ method, path }) => method === "DELETE" && path.includes("/disks/")),
  ).toHaveLength(1);
  expect(await provider.deleteDisk({ id: computeComputerId, name: restored }, signal)).toBe(true);
});

it("attaches the snapshot schedule once to a boot disk that lacks it, and reads it only once", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  await provider.create(computeCreate, signal);
  const bootDisk = fake.disks.get(computeInstanceName)!;
  expect(bootDisk.resourcePolicies).toEqual([
    `https://www.googleapis.com/compute/v1/${snapshotSchedulePath}`,
  ]);
  // A Home created before its disks took the schedule.
  bootDisk.resourcePolicies = [];
  const check = vi.fn(async () => {});
  await provider.ensureSnapshotSchedule(ref, signal, check);
  await provider.ensureSnapshotSchedule(ref, signal, check);
  const attach = reqs(fake, "POST", `${zonePath}/disks/${computeInstanceName}/addResourcePolicies`);
  expect(attach).toHaveLength(1);
  expect(attach[0]?.body).toEqual({ resourcePolicies: [snapshotSchedulePath] });
  expect(check).toHaveBeenCalledOnce();
  expect(bootDisk.resourcePolicies).toHaveLength(1);
  expect(reqs(fake, "GET", `${zonePath}/disks/${computeInstanceName}`)).toHaveLength(2);
  // A disk that has it already is read and left alone.
  await fake.adapter().ensureSnapshotSchedule(ref, signal, check);
  expect(
    reqs(fake, "POST", `${zonePath}/disks/${computeInstanceName}/addResourcePolicies`),
  ).toHaveLength(1);
});

it("traces each snapshot to its Cloud Computer by its source disk and deletes only that one's", async () => {
  const fake = new ComputeFake();
  const provider = fake.adapter();
  const prefix = `os-${computeComputerId.replace("_", "-")}`;
  const other = "os-cc-00000000-0000-4000-8000-000000000002";
  const own = [
    fake.addSnapshot(computeInstanceName),
    fake.addSnapshot(`${prefix}-2`),
    fake.addSnapshot(`${prefix}-3-r202612091530`),
  ];
  const taking = fake.addSnapshot(`${prefix}-3`, "CREATING");
  for (const name of [`${other}-3`, `${prefix}-3x`, `${prefix}-3-ip-x`, "data-disk"])
    fake.addSnapshot(name);
  fake.addSnapshot(computeInstanceName, "READY", "projects/another-project/zones/us-central1-a");
  expect(await provider.listManagedSnapshots(signal)).toEqual([
    ...[...own, taking].map((name) => ({ id: computeComputerId, name })),
    { id: other.replace("os-cc-", "cc_"), name: "snapshot-5" },
  ]);
  const check = vi.fn(async () => {});
  for (const name of own)
    expect(await provider.deleteSnapshot({ id: computeComputerId, name }, signal, check)).toBe(
      true,
    );
  expect(await provider.deleteSnapshot({ id: computeComputerId, name: taking }, signal)).toBe(
    false,
  );
  await expect(
    provider.deleteSnapshot({ id: computeComputerId, name: "snapshot-5" }, signal),
  ).rejects.toThrow("belongs to a different Cloud Computer");
  expect(check).toHaveBeenCalledTimes(3);
  expect(reqs(fake, "DELETE", `${globalPath}/snapshots/${own[0]}`)).toHaveLength(1);
  expect([...fake.snapshots.keys()]).not.toContain(own[0]);
  expect(fake.snapshots.size).toBe(6);
  // A snapshot already gone is gone.
  expect(await provider.deleteSnapshot({ id: computeComputerId, name: own[0]! }, signal)).toBe(
    true,
  );
});
