import { createId } from "@opensteer/core";
import { placeStatus } from "@opensteer/protocol/deployment-status";
import type { DeploymentAccessSnapshot, DeploymentStatusInfo } from "@opensteer/protocol/desktop";
import { describe, expect, it } from "vitest";
import { placeCount, placeRows } from "./places.js";

it("offers an update only where this app holds a route to the computer", () => {
  const reachable = createId("deployment");
  const listed = createId("deployment");
  const statusInfo = placeStatus.unavailable("host-too-old", "Studio Mac");
  const rows = placeRows(
    {
      account: { available: true, status: "signed-in" },
      deployments: [
        {
          id: reachable,
          name: "Studio Mac",
          kind: "personal",
          availableActions: [],
          canonicalOrigin: "http://127.0.0.1:1",
          onThisComputer: false,
          source: "manual",
          status: "idle",
          statusInfo,
        },
      ],
      selectedDeploymentId: null,
      unavailable: [{ deploymentId: listed, name: "Lab", reason: "host-too-old" }],
    } as unknown as DeploymentAccessSnapshot,
    { thisComputer: "This Mac" },
  );
  expect(Object.fromEntries(rows.map((row) => [row.id, row.updatable]))).toEqual({
    [reachable]: true,
    [listed]: false,
  });
});

it("marks client-too-old rows (cataloged and unavailable) as needing a local app update", () => {
  const cataloged = createId("deployment");
  const unavailable = createId("deployment");
  const hostOld = createId("deployment");
  const rows = placeRows(
    {
      account: { available: true, status: "signed-in" },
      deployments: [
        {
          id: cataloged,
          name: "Newer Mac",
          kind: "personal",
          availableActions: [],
          canonicalOrigin: "http://127.0.0.1:1",
          onThisComputer: false,
          source: "manual",
          status: "idle",
          statusInfo: placeStatus.unavailable("client-too-old", "Newer Mac"),
        },
        {
          id: hostOld,
          name: "Older Mac",
          kind: "personal",
          availableActions: [],
          canonicalOrigin: "http://127.0.0.1:2",
          onThisComputer: false,
          source: "manual",
          status: "idle",
          statusInfo: placeStatus.unavailable("host-too-old", "Older Mac"),
        },
      ],
      selectedDeploymentId: null,
      unavailable: [
        { deploymentId: unavailable, name: "Newer Account Mac", reason: "client-too-old" },
      ],
    } as unknown as DeploymentAccessSnapshot,
    { thisComputer: "This Mac" },
  );
  expect(Object.fromEntries(rows.map((row) => [row.id, row.appNeedsUpdate]))).toEqual({
    [cataloged]: true,
    [unavailable]: true,
    [hostOld]: false,
  });
});

it('calls a Home on a Mac "Mac" under its own name, from the one table of kinds', () => {
  const ids = [createId("deployment"), createId("deployment"), createId("deployment")];
  const deployment = (id: string, name: string) => ({
    id,
    name,
    kind: "personal",
    availableActions: ["select"],
    canonicalOrigin: "http://127.0.0.1:1",
    onThisComputer: false,
    source: "account",
    status: "idle",
    statusInfo: placeStatus.unavailable("host-too-old", name),
  });
  const facts = (homeName: string | null) => ({ homeName, needsYou: 0, unread: false });
  const rows = placeRows(
    {
      account: { available: true, status: "signed-in" },
      deployments: [
        deployment(ids[0]!, "Tim’s Opensteer"),
        deployment(ids[1]!, "Mac mini"),
        deployment(ids[2]!, "Studio"),
      ],
      selectedDeploymentId: null,
      unavailable: [],
    } as unknown as DeploymentAccessSnapshot,
    {
      thisComputer: "This Mac",
      facts: new Map([
        [ids[0]!, facts("Mac mini")],
        [ids[1]!, facts("Mac mini")],
        [ids[2]!, facts(null)],
      ]),
    },
  );
  // A computer elsewhere may not be a Mac, so it is not called one; how it is follows its kind.
  expect(Object.fromEntries(rows.map((row) => [row.name, row.detail]))).toEqual({
    "Tim’s Opensteer": "Computer · Needs update",
    "Mac mini": "Computer · Needs update",
    Studio: "Computer · Needs update",
  });
});

describe("what kind of Home a row is", () => {
  const cloud = createId("deployment");
  const mac = createId("deployment");
  const server = createId("deployment");
  const here = createId("deployment");
  const gone = createId("deployment");
  const deployment = (id: string, name: string, origin: string, onThisComputer = false) => ({
    id,
    name,
    kind: "personal",
    availableActions: ["select"],
    canonicalOrigin: origin,
    onThisComputer,
    source: "account",
    status: "idle",
    statusInfo: placeStatus.unavailable("host-too-old", name),
  });
  const rows = (known: ReadonlySet<string> | null) =>
    placeRows(
      {
        account: { available: true, status: "signed-in" },
        deployments: [
          deployment(cloud, "Mine in the cloud", "https://w3r8.cloud.opensteer.example"),
          deployment(mac, "Studio", "http://127.0.0.1:4310"),
          deployment(server, "Basement", "https://home.example.net"),
          deployment(here, "Here", "http://127.0.0.1:4311", true),
        ],
        selectedDeploymentId: null,
        unavailable: [{ deploymentId: gone, name: "Away", reason: "host-unavailable" }],
      } as unknown as DeploymentAccessSnapshot,
      { thisComputer: "This Mac", cloud: known },
    );
  const kinds = (list: ReturnType<typeof rows>) =>
    Object.fromEntries(list.map((row) => [row.name, [row.detail, row.icon]]));

  it("calls a Cloud Computer a Cloud Computer, with the cloud, never a laptop", () => {
    expect(kinds(rows(new Set([cloud, gone])))).toEqual({
      "Mine in the cloud": ["Cloud Computer · Needs update", "cloud"],
      Studio: ["Computer · Needs update", "laptop"],
      Basement: ["Server · Needs update", "server"],
      Here: ["This Mac · Needs update", "laptop"],
      // A Home this app cannot reach is named what the Account says it is, too, and a Cloud
      // Computer that doesn't answer is not responding, never asleep or offline.
      Away: ["Cloud Computer · Not responding", "cloud"],
    });
  });

  it("names a place it can't reach by what the list says it runs on, even without the Cloud read", () => {
    const away = (kind: "cloud" | "computer" | "server") =>
      placeRows(
        {
          account: { available: true, status: "signed-in" },
          deployments: [],
          selectedDeploymentId: null,
          unavailable: [{ deploymentId: gone, kind, name: "Away", reason: "host-unavailable" }],
        } as unknown as DeploymentAccessSnapshot,
        { thisComputer: "This Mac", cloud: null },
      ).map((row) => [row.detail, row.icon]);
    expect(away("cloud")).toEqual([["Cloud Computer · Not responding", "cloud"]]);
    expect(away("computer")).toEqual([["Computer · Asleep", "laptop"]]);
    expect(away("server")).toEqual([["Server · Not responding", "server"]]);
  });

  it("gives a personal Home on a server the server icon, and no kind while the Account can't say", () => {
    expect(kinds(rows(new Set()))).toMatchObject({
      "Mine in the cloud": ["Server · Needs update", "server"],
      Basement: ["Server · Needs update", "server"],
      Away: ["Not responding", "server"],
    });
    // The read failed or hasn't answered: no kind, never a wrong one, and never its address.
    expect(kinds(rows(null))).toMatchObject({
      "Mine in the cloud": ["Needs update", "globe"],
      Basement: ["Needs update", "globe"],
      // A computer of the person's own is one whatever that read says.
      Studio: ["Computer · Needs update", "laptop"],
      Here: ["This Mac · Needs update", "laptop"],
    });
    for (const row of rows(null)) expect(row.detail).not.toMatch(/\.example|127\.0\.0\.1/u);
  });

  it("says how each computer is in the words Devices says it: Awake or Asleep, On or Not responding", () => {
    const at = (statusInfo: DeploymentStatusInfo, extra: Record<string, unknown> = {}) =>
      placeRows(
        {
          account: { available: true, status: "signed-in" },
          deployments: [
            { ...deployment(mac, "Studio", "http://127.0.0.1:4310"), statusInfo, ...extra },
            {
              ...deployment(cloud, "Mine in the cloud", "https://w3r8.cloud.opensteer.example"),
              statusInfo,
              ...extra,
            },
          ],
          selectedDeploymentId: null,
          unavailable: [],
        } as unknown as DeploymentAccessSnapshot,
        { thisComputer: "This Mac", cloud: new Set([cloud]) },
      ).map((row) => row.detail);
    // Rows sort by name: "Mine in the cloud", then "Studio".
    expect(at(placeStatus.ready())).toEqual(["Cloud Computer · On", "Computer · Awake"]);
    expect(at(placeStatus.asleep("x"))).toEqual([
      "Cloud Computer · Not responding",
      "Computer · Asleep",
    ]);
    expect(at(placeStatus.notResponding("x"))).toEqual([
      "Cloud Computer · Not responding",
      "Computer · Asleep",
    ]);
    expect(at(placeStatus.signedOut("x"), { mainComputerSignedOut: true })[1]).toBe(
      "Computer · Needs to sign in again",
    );
    expect(at(placeStatus.couldNotCheck())[1]).toBe("Computer · Couldn’t check");
  });
});

it("counts what the list shows: listed places, then unavailable ones not listed again", () => {
  const listed = createId("deployment");
  const snapshot = {
    account: { available: true, status: "signed-in" },
    deployments: [
      {
        id: listed,
        name: "Studio Mac",
        kind: "personal",
        availableActions: ["select"],
        canonicalOrigin: "http://127.0.0.1:1",
        onThisComputer: false,
        source: "account",
        status: "idle",
        statusInfo: placeStatus.ready(),
      },
    ],
    selectedDeploymentId: null,
    unavailable: [
      { deploymentId: listed, name: "Studio Mac", reason: "host-too-old" },
      { deploymentId: createId("deployment"), name: "Lab", reason: "host-too-old" },
    ],
  } as unknown as DeploymentAccessSnapshot;
  expect(placeCount(snapshot)).toBe(2);
  expect(placeCount(snapshot)).toBe(placeRows(snapshot, { thisComputer: "This Mac" }).length);
  expect(placeCount({ deployments: snapshot.deployments, unavailable: [] })).toBe(1);
});
