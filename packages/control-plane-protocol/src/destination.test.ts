import { createId } from "@opensteer/core";
import { hostKeyFingerprint } from "@opensteer/deployment-authority";
import { describe, expect, it } from "vitest";
import {
  AccountDeploymentDirectoryEntrySchema,
  destinationReady,
  openableOpensteers,
  opensteerDestination,
  opensteerKind,
  runsOnName,
  type AccountDeploymentDirectoryEntry,
  type CloudComputerView,
  type Opensteer,
  type OpensteerProbe,
} from "./index.js";

const now = new Date("2026-12-16T12:00:00.000Z");
const reach = (opensteers: readonly Opensteer[]) => opensteers.map((one) => [one.kind, one.reach]);
const probes = (...pairs: [AccountDeploymentDirectoryEntry, OpensteerProbe][]) =>
  new Map(pairs.map(([entry, probe]) => [entry.id, probe]));
const cloud = (status: CloudComputerView["status"], deploymentId?: string) =>
  ({
    egress: "assigned",
    id: "cc_1",
    status,
    ...(deploymentId ? { deploymentId } : {}),
    ...(status === "suspended" || status === "needs_attention"
      ? { reason: "Billing failed." }
      : {}),
  }) as CloudComputerView;

describe("the Opensteers an app can open", () => {
  it("opens a computer while it answers, and says why it can't otherwise", () => {
    const ready = computer("ready");
    const asleep = computer("offline");
    const paused = computer("ready", { kind: "mac", signedOut: true });
    const unreachable = computer("off");
    expect(reach(openableOpensteers([ready, asleep, paused], [], now))).toEqual([
      ["computer", { open: "route" }],
      ["computer", { cant: "asleep" }],
      ["computer", { cant: "paused" }],
    ]);
    expect(reach(openableOpensteers([unreachable], [], now))).toEqual([
      ["computer", { cant: "unreachable" }],
    ]);
  });

  it("trusts what the app learned by trying over the account's last-seen time", () => {
    const looksAwake = computer("ready");
    const looksAsleep = computer("offline");
    expect(
      reach(
        openableOpensteers(
          [looksAwake, looksAsleep],
          [],
          now,
          probes([looksAwake, "silent"], [looksAsleep, "answers"]),
        ),
      ),
    ).toEqual([
      ["computer", { cant: "asleep" }],
      ["computer", { open: "route" }],
    ]);
    // The app reaches the computer it runs on without a route.
    const here = computer("off");
    expect(reach(openableOpensteers([here], [], now, probes([here, "answers"])))).toEqual([
      ["computer", { open: "route" }],
    ]);
    // Signed out stays paused, whatever answers.
    const paused = computer("ready", { kind: "mac", signedOut: true });
    expect(reach(openableOpensteers([paused], [], now, probes([paused, "answers"])))).toEqual([
      ["computer", { cant: "paused" }],
    ]);
  });

  it("keeps what it runs on when it can't be opened", () => {
    const server = atItsAddress();
    const onCloud = atItsAddress();
    const routedCloud = computer("ready", { kind: "cloud-computer" });
    expect(
      reach(
        openableOpensteers(
          [server, onCloud, routedCloud],
          [cloud("ready", onCloud.id)],
          now,
          probes([server, "silent"], [onCloud, "silent"], [routedCloud, "silent"]),
        ),
      ),
    ).toEqual([
      ["server", { cant: "unreachable" }],
      ["cloud", { cant: "not-responding" }],
      ["cloud", { cant: "not-responding" }],
    ]);
  });

  it("tells the computer it runs on from the Opensteer's own name, which stays after a move", () => {
    const moved = computer("ready", { kind: "cloud-computer" });
    const [one] = openableOpensteers([moved], null, now);
    expect(one).toMatchObject({ computer: "Cloud Computer", kind: "cloud" });
    expect(one!.computer).not.toBe(one!.entry.name);
    // From before any computer told the Account: nothing is made up.
    expect(
      openableOpensteers([{ ...moved, mainComputer: null }], null, now)[0]?.computer,
    ).toBeNull();
    expect(runsOnName("cloud", "Cloud Computer").within).toBe("your Cloud Computer");
    expect(runsOnName("computer", "Mac mini").start).toBe("Mac mini");
    expect(runsOnName("computer", null)).toEqual({
      start: "Your computer",
      within: "your computer",
    });
  });

  it("names what a record runs on for an app that couldn't reach it", () => {
    const onCloud = atItsAddress();
    expect(opensteerKind(atItsAddress(), null)).toBe("server");
    expect(opensteerKind(onCloud, [cloud("ready", onCloud.id)])).toBe("cloud");
    expect(opensteerKind(onCloud, [cloud("preparing", onCloud.id)])).toBe("server");
    expect(opensteerKind(computer("offline"), null)).toBe("computer");
    expect(opensteerKind(computer("offline", { kind: "cloud-computer" }), null)).toBe("cloud");
  });

  it("says a stopped Cloud Computer is stopped before offering its address", () => {
    const onCloud = atItsAddress();
    for (const status of ["suspended", "needs_attention"] as const)
      expect(reach(openableOpensteers([onCloud], [cloud(status, onCloud.id)], now))).toEqual([
        ["cloud", { cant: "cloud-stopped" }],
      ]);
  });

  it("judges a Cloud Computer that only went silent by its route, like any other Home", () => {
    const silent = (id: string) => ({
      ...cloud("ready", id),
      silent: true as const,
    });
    const away = computer("offline", { kind: "cloud-computer" });
    expect(reach(openableOpensteers([away], [silent(away.id)], now))).toEqual([
      ["cloud", { cant: "not-responding" }],
    ]);
    expect(
      reach(openableOpensteers([away], [silent(away.id)], now, probes([away, "answers"]))),
    ).toEqual([["cloud", { open: "route" }]]);
  });

  it("leaves out a computer nothing can reach whenever anything else is left", () => {
    const stale = computer("off");
    const asleep = computer("offline");
    expect(reach(openableOpensteers([stale, asleep], [], now))).toEqual([
      ["computer", { cant: "asleep" }],
    ]);
    // With nothing else, the newest stays to say why it can't open.
    const older = computer("off");
    expect(openableOpensteers([stale, older], [], now).map(({ entry }) => entry)).toEqual([stale]);
  });

  it("leaves out what can never be opened", () => {
    const server = atItsAddress();
    const unreadable = AccountDeploymentDirectoryEntrySchema.parse({
      ...computer("ready"),
      connectRoute: { schemaVersion: 999 },
    });
    const retired = atItsAddress();
    const envelope = retired.authorityEnvelope as { readonly document: object };
    const team = AccountDeploymentDirectoryEntrySchema.parse({
      ...retired,
      authorityEnvelope: {
        ...envelope,
        document: { ...envelope.document, deploymentShape: { kind: "team" } },
      },
    });
    const insecure = AccountDeploymentDirectoryEntrySchema.parse({
      ...atItsAddress(),
      canonicalOrigin: "http://127.0.0.1:4310",
    });
    const deleting = { ...computer("ready"), lifecycle: "deleting" } as unknown as typeof server;
    expect(
      reach(openableOpensteers([unreadable, team, insecure, deleting, server], [], now)),
    ).toEqual([["server", { open: "origin", origin: "https://box.opensteer.test" }]]);
  });
});

describe("where a signed-in person goes", () => {
  const ready = openableOpensteers([computer("ready")], [], now);
  const asleep = openableOpensteers([computer("offline")], [], now);

  it("opens the one Opensteer, or says why it can't", () => {
    expect(opensteerDestination(ready, [])).toEqual({ kind: "open", opensteer: ready[0] });
    expect(opensteerDestination(asleep, [])).toEqual({ kind: "cant-open", opensteer: asleep[0] });
    expect(destinationReady(opensteerDestination(ready, []))).toBe(true);
    expect(destinationReady(opensteerDestination(asleep, []))).toBe(false);
  });

  it("asks which one when an older account lists more, even if one can't open now", () => {
    const both = [...asleep, ...ready];
    expect(opensteerDestination(both, null)).toEqual({ kind: "choose", opensteers: both });
    expect(destinationReady(opensteerDestination(both, null))).toBe(true);
  });

  it("with none, asks where, or follows the Cloud Computer being set up", () => {
    expect(opensteerDestination([], [])).toEqual({ kind: "where" });
    expect(opensteerDestination([], null)).toEqual({ kind: "where" });
    expect(opensteerDestination([], [cloud("deleted")])).toEqual({ kind: "where" });
    expect(opensteerDestination([], [cloud("preparing")]).kind).toBe("cloud-setup");
    expect(opensteerDestination([], [cloud("suspended")]).kind).toBe("cloud-stopped");
  });

  it("follows a Cloud Computer that took its owner until its Home is first heard", () => {
    const claimed = computer("off", { kind: "cloud-computer" });
    const listed = openableOpensteers([claimed], [cloud("preparing", claimed.id)], now);
    expect(opensteerDestination(listed, [cloud("preparing", claimed.id)]).kind).toBe("cloud-setup");
    // One being set up for another Opensteer hides nothing.
    expect(opensteerDestination(listed, [cloud("preparing")]).kind).toBe("cant-open");
  });
});

function computer(
  state: "ready" | "offline" | "off",
  mainComputer: {
    readonly kind: "mac" | "cloud-computer";
    readonly signedOut?: boolean;
  } | null = null,
): AccountDeploymentDirectoryEntry {
  const deploymentId = createId("deployment");
  const authority = authorityEnvelope(deploymentId, "http://127.0.0.1:4310");
  return directoryEntry(
    {
      accountLink: {
        generation: "g".repeat(43),
        issuer: "https://account.opensteer.test",
        subject: `acct_${crypto.randomUUID()}`,
      },
      authorityEnvelope: authority,
      connectResourceState: state === "off" ? "disabled" : "ready",
      connectRoute:
        state === "off"
          ? null
          : {
              document: {
                authority: authority.document,
                documentVersion: 2,
                purpose: "opensteer-personal-access-route",
                route: { generation: 4, kind: "connect", origin: "https://connect.opensteer.test" },
              },
              publicKey: authority.publicKey,
              schemaVersion: 1,
              signature: "A".repeat(86),
            },
      id: deploymentId,
      lastSeenAt:
        state === "off"
          ? null
          : state === "ready"
            ? { expiresAt: "2026-12-16T12:01:00.000Z", observedAt: "2026-12-16T11:59:00.000Z" }
            : { expiresAt: "2026-12-16T11:01:00.000Z", observedAt: "2026-12-16T10:59:00.000Z" },
      reachability: "routed",
    },
    mainComputer && {
      kind: mainComputer.kind,
      lastSeenAt: "2026-12-16T11:00:00.000Z",
      name: mainComputer.kind === "mac" ? "Sam’s Mac mini" : "Cloud Computer",
      ...(mainComputer.signedOut ? { signedOut: true } : {}),
    },
  );
}

function atItsAddress(): AccountDeploymentDirectoryEntry {
  const deploymentId = createId("deployment");
  return directoryEntry(
    {
      authorityEnvelope: authorityEnvelope(deploymentId, "https://box.opensteer.test"),
      canonicalOrigin: "https://box.opensteer.test",
      id: deploymentId,
      reachability: "canonical",
    },
    null,
  );
}

function directoryEntry(
  fields: { readonly authorityEnvelope: ReturnType<typeof authorityEnvelope> } & Record<
    string,
    unknown
  >,
  mainComputer: unknown,
): AccountDeploymentDirectoryEntry {
  const { document, publicKey } = fields.authorityEnvelope;
  return AccountDeploymentDirectoryEntrySchema.parse({
    access: "owner",
    generation: 1,
    lifecycle: "active",
    name: "Sam’s Opensteer",
    updatedAt: "2026-12-16T11:00:00.000Z",
    epoch: 1,
    lastBackupAt: null,
    leaseExpired: false,
    mainComputer,
    transfer: null,
    authority: {
      canonicalOrigin: document.canonicalOrigin,
      deploymentId: document.deploymentId,
      hostInstanceId: document.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(publicKey.spki),
    },
    ...fields,
  });
}

function authorityEnvelope(deploymentId: ReturnType<typeof createId>, canonicalOrigin: string) {
  return {
    document: {
      canonicalOrigin,
      deploymentId,
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    },
    publicKey: { algorithm: "Ed25519", spki: "A".repeat(59) },
    signature: "A".repeat(86),
  } as const;
}
