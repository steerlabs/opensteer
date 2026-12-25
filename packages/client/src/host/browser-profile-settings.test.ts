import { createId, type ThreadId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { browserAccessHomeChoice, browserAccessResponse } from "./browser-access.js";
import {
  browserProfileDeleteConsequence,
  browserProfileDeletionRows,
  browserProfileSettingsRows,
  browserSignInCopyResultWords,
  profileHomeChoice,
  profileRoomRefusal,
} from "./browser-profile-settings.js";

describe("browser profile settings", () => {
  it("handles absent deletion fields and an unavailable computer name", () => {
    expect(browserProfileDeletionRows({ machines: [] })).toEqual([]);
    expect(
      browserProfileDeletionRows({
        machines: [],
        browserProfileDeletions: [
          { profileId: "bpr_deleted", computerId: "rnr_missing", state: "pending-computer" },
        ],
      }),
    ).toEqual([
      { profileId: "bpr_deleted", status: "Will be erased when its device is back online" },
    ]);
  });

  it("says what a deleted profile is waiting for as its computer goes offline and returns", () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      const computerId = createId("runner");
      const machine = {
        ...mock.getSnapshot().machines[0]!,
        selfRunnerId: computerId,
        name: "Main computer",
        status: "online" as const,
      };
      const snapshot = {
        machines: [machine],
        browserProfileDeletions: [
          { profileId: "bpr_deleted", computerId, state: "pending-computer" as const },
        ],
      };
      expect(browserProfileDeletionRows(snapshot)).toEqual([
        { profileId: "bpr_deleted", status: "Not erased yet" },
      ]);
      for (const status of [
        "offline",
        "pending",
        "needs-update",
        "updating",
        "update-pending",
      ] as const) {
        expect(
          browserProfileDeletionRows({ ...snapshot, machines: [{ ...machine, status }] }),
          status,
        ).toEqual([
          { profileId: "bpr_deleted", status: "Will be erased when Main computer is back online" },
        ]);
      }

      expect(browserProfileDeletionRows({ ...snapshot, browserProfileDeletions: [] })).toEqual([]);
    } finally {
      mock.dispose();
    }
  });

  it("lists profiles by name with the projects allowed and says what deleting takes", () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      const base = mock.getSnapshot();
      const rows = browserProfileSettingsRows(
        {
          ...base,
          browserProfiles: [
            { homeRunnerId: null, id: "bpr_work", name: "Work" },
            { homeRunnerId: null, id: "bpr_shopping", name: "Shopping" },
          ],
        },
        null,
      );

      expect(rows.map((row) => row.profile.name)).toEqual(["Shopping", "Work"]);
      expect(browserProfileDeleteConsequence({ ...rows[1]!, tabs: 2 })).toBe(
        "Its sign-ins and site data are erased from this Opensteer. The 2 tabs using it close. This can’t be undone.",
      );
      expect(browserProfileDeleteConsequence(rows[0]!)).toBe(
        "Its sign-ins and site data are erased from this Opensteer. This can’t be undone.",
      );
    } finally {
      mock.dispose();
    }
  });

  it("says of a cloud browser that cannot open why, beside its profile", () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      const snapshot = mock.getSnapshot();
      const runnerId = snapshot.machines[0]!.id;
      const place = { computerId: runnerId };
      const hosted = { ...place, browserId: "one", profileId: "bpr_main" };
      const rows = browserProfileSettingsRows(
        {
          ...snapshot,
          browserProfiles: ["Main", "Gone", "Quiet", "Work"].map((name) => ({
            homeRunnerId: runnerId,
            id: "bpr_" + name.toLowerCase(),
            name,
          })),
          browserPlacements: [
            {
              kind: "runner",
              runnerId,
              label: "Cloud",
              runtimeId: null,
              available: true,
              environmentIds: [],
              hosted,
              hostedOthers: [
                { ...place, browserId: "two", profileId: "bpr_gone", missing: "erased" },
                { ...place, browserId: "three", profileId: "bpr_quiet", missing: "unlisted" },
                { ...place, browserId: "four", profileId: "bpr_work" },
              ],
            },
          ],
        },
        null,
      );
      expect(Object.fromEntries(rows.map((row) => [row.profile.name, row.missing]))).toEqual({
        Main: null,
        Gone: "This cloud browser was erased. Delete its profile to remove its tabs.",
        Quiet: "This cloud browser isn’t available right now.",
        Work: null,
      });
      const quiet = rows.find((row) => row.profile.name === "Quiet")!;
      expect(browserProfileDeleteConsequence(quiet)).toBe(
        "Its history is erased from this Opensteer. This can’t be undone.",
      );
    } finally {
      mock.dispose();
    }
  });

  it("names where a profile lives only away from it, and says when it has none yet", () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      const snapshot = mock.getSnapshot();
      const id = (name: string) => snapshot.machines.find((machine) => machine.name === name)!.id;
      const mini = id("Mac mini");
      const where = (hereId: string | null, source = snapshot) =>
        Object.fromEntries(
          browserProfileSettingsRows(source, hereId).map((row) => [
            row.profile.name,
            row.unopened
              ? "unopened"
              : row.device && `${row.device.name}${row.device.online ? "" : " · Offline"}`,
          ]),
        );
      expect(where(mini)).toEqual({
        Design: "Studio Mac",
        Personal: null,
        Shopping: "Alex's iPhone",
        Travel: "Studio iMac · Offline",
        Work: null,
      });
      // A browser tab can't say which computer it is on, so every device is named.
      expect(where(null)).toMatchObject({ Personal: "Mac mini", Shopping: "Alex's iPhone" });
      expect(where(id("Alex's iPhone"))).toMatchObject({ Personal: "Mac mini", Shopping: null });
      const old = snapshot.browserProfiles.map((profile) =>
        profile.name === "Work" ? { ...profile, homeRunnerId: null } : profile,
      );
      expect(where(mini, { ...snapshot, browserProfiles: old }).Work).toBe("unopened");
    } finally {
      mock.dispose();
    }
  });

  it("starts a new profile on this device, else the main computer, else the first listed", () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      const snapshot = mock.getSnapshot();
      const id = (name: string) => snapshot.machines.find((machine) => machine.name === name)!.id;
      const choice = (hereId: string | null, source = snapshot) => {
        const homes = profileHomeChoice(source, hereId);
        return (
          homes && {
            initial: homes.options.find((option) => option.id === homes.initial)!.name,
            options: homes.options.map(({ name }) => name),
          }
        );
      };
      expect(choice(id("Alex's iPhone"))).toEqual({
        initial: "Alex's iPhone",
        options: ["Alex's iPhone", "Alex's MacBook Pro", "Mac mini", "Studio iMac", "Studio Mac"],
      });
      expect(choice(null)?.initial).toBe("Mac mini");
      // A device that can't hold profiles is no default, though the reader is at it.
      expect(choice(id("Pixel 7"))?.initial).toBe("Mac mini");
      // Nothing to choose: one device, or a Host that does not say.
      expect(choice(null, { ...snapshot, browserProfileHomes: [id("Mac mini")] })).toBeNull();
      expect(choice(null, { ...snapshot, browserProfileHomes: undefined })).toBeNull();

      // A Cloud Computer is a choice while it has room for one more browser.
      const [studio, mini] = [id("Studio Mac"), id("Mac mini")];
      const hosted = { browserId: "one", computerId: studio, profileId: "bpr_cloud" };
      const cloud = (hostedRoom: number | undefined, homes: string[]) => ({
        ...snapshot,
        browserProfileHomes: homes,
        browserPlacements: [
          {
            kind: "runner" as const,
            runnerId: studio,
            label: "Studio Mac",
            runtimeId: null,
            available: true,
            environmentIds: [],
            hosted,
            hostedRoom,
          },
        ],
      });
      expect(choice(studio, cloud(1, [studio, mini]))).toEqual({
        initial: "Studio Mac",
        options: ["Studio Mac", "Mac mini"],
      });
      // Full, or a Home that says nothing of room: the other device, by name, so that the Home does
      // not take the full one by itself.
      for (const room of [0, undefined])
        expect(choice(studio, cloud(room, [studio, mini]))).toEqual({
          initial: "Mac mini",
          options: ["Mac mini"],
        });
      expect(choice(studio, cloud(0, [studio]))).toBeNull();
      // Nothing to choose is one thing, no room anywhere another.
      const one = "This Cloud Computer has room for one browser profile.";
      expect(profileRoomRefusal(cloud(0, [studio]))).toBe(one);
      expect(profileRoomRefusal(cloud(undefined, [studio]))).toBe(one);
      expect(profileRoomRefusal(cloud(1, [studio]))).toBeNull();
      expect(profileRoomRefusal(cloud(0, [studio, mini]))).toBeNull();
      expect(profileRoomRefusal(cloud(0, []))).toBeNull();
      expect(profileRoomRefusal(snapshot)).toBeNull();
      expect(profileRoomRefusal({ browserProfileHomes: undefined })).toBeNull();
      const others = [
        { ...hosted, browserId: "two" },
        { ...hosted, browserId: "three" },
        { ...hosted, browserId: "four", missing: "erased" as const },
      ];
      const [placement] = cloud(0, [studio]).browserPlacements;
      expect(
        profileRoomRefusal({
          browserProfileHomes: [studio],
          browserPlacements: [{ ...placement!, hostedOthers: others }],
        }),
      ).toBe("This Cloud Computer has room for 3 browser profiles.");

      // One an agent asked for starts where the Host would put it, never on the reader's device.
      const asking = createId("thread");
      const asked = (threadId: ThreadId, source = snapshot) =>
        browserAccessHomeChoice(
          {
            ...source,
            threads: [{ ...snapshot.threads[0]!, id: asking, environmentId: "env_studio" }],
            environments: [
              { ...snapshot.environments[0]!, id: "env_studio", runnerId: id("Studio Mac") },
            ],
          },
          id("Alex's iPhone"),
          { originatingThreadId: threadId },
        )?.initial;
      expect(asked(asking)).toBe(id("Studio Mac"));
      expect(asked(createId("thread"))).toBe(id("Mac mini"));
      expect(asked(asking, { ...snapshot, browserProfileHomes: [id("Mac mini")] })).toBe(undefined);
      expect(browserAccessResponse({ kind: "new" }, " Travel ", id("Studio Mac"))).toEqual({
        kind: "external",
        value: {
          decision: "fulfilled",
          createProfile: { name: "Travel", homeRunnerId: id("Studio Mac") },
        },
      });
    } finally {
      mock.dispose();
    }
  });

  it("explains Chrome On specific sites hidden cookies in browserSignInCopyResultWords", () => {
    expect(
      browserSignInCopyResultWords({
        copied: 1,
        limitedAccess: ["https://site27.test"],
        skipped: [],
      }),
    ).toEqual({
      summary: "Copied sign-ins for 1 site.",
      note: "Chrome’s “On specific sites” access may have hidden some cookies for site27.test. Switch it to “On all sites” in Chrome and copy again if it asks you to sign in.",
    });

    expect(
      browserSignInCopyResultWords({
        copied: 2,
        limitedAccess: ["https://alpha.test", "https://beta.test"],
        skipped: [],
      }),
    ).toEqual({
      summary: "Copied sign-ins for 2 sites.",
      note: "Chrome’s “On specific sites” access may have hidden some cookies for alpha.test and beta.test. Switch it to “On all sites” in Chrome and copy again if they ask you to sign in.",
    });
  });
});
