import { createId, type ThreadId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { browserChoices } from "./browser-choice.js";
import { browserAccessHomeChoice, browserAccessResponse } from "./browser-access.js";
import {
  browserProfileAccount,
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
      const rows = browserProfileSettingsRows({
        ...base,
        browserProfiles: [
          { homeRunnerId: null, id: "bpr_work", name: "Work" },
          { homeRunnerId: null, id: "bpr_shopping", name: "Shopping" },
        ],
      });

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
      const cloud = {
        ...snapshot,
        browserProfiles: ["Main", "Gone", "Quiet", "Work"].map((name) => ({
          homeRunnerId: runnerId,
          id: "bpr_" + name.toLowerCase(),
          name,
        })),
        browserPlacements: [
          {
            kind: "runner" as const,
            runnerId,
            label: "Cloud",
            runtimeId: null,
            available: true,
            environmentIds: [],
            hosted,
            hostedOthers: [
              { ...place, browserId: "two", profileId: "bpr_gone", missing: "erased" as const },
              {
                ...place,
                browserId: "three",
                profileId: "bpr_quiet",
                missing: "unlisted" as const,
              },
              { ...place, browserId: "four", profileId: "bpr_work" },
            ],
          },
        ],
      };
      const ownerProfile = {
        name: "Test",
        version: null,
        email: "owner@example.test",
        accountBacked: true,
      };
      expect(browserProfileAccount({ ...cloud, ownerProfile })).toBe(ownerProfile.email);
      expect(browserProfileAccount({ browserPlacements: [], ownerProfile })).toBeNull();
      expect(
        browserProfileAccount({
          ...cloud,
          ownerProfile: { ...ownerProfile, accountBacked: false },
        }),
      ).toBeNull();
      const rows = browserProfileSettingsRows(cloud);
      const order = ["Main", "Gone", "Quiet", "Work"];
      expect(rows.map((row) => row.profile.name)).toEqual(order);
      expect(
        browserChoices(cloud, { local: false, runnerId: null }).map((row) => row.presentation.name),
      ).toEqual(order);
      expect(rows.filter((row) => row.main).map((row) => row.profile.name)).toEqual(["Main"]);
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

  it("names every assigned computer, including this one, and keeps unassigned profiles distinct", () => {
    const mock = new MockHostClient({ latencyMs: 0 });
    try {
      const snapshot = mock.getSnapshot();
      const where = (source = snapshot) =>
        Object.fromEntries(
          browserProfileSettingsRows(source).map((row) => [
            row.profile.name,
            row.unopened
              ? "unopened"
              : row.device && `${row.device.name}${row.device.online ? "" : " · Offline"}`,
          ]),
        );
      expect(where()).toEqual({
        Design: "Studio Mac",
        Personal: "Mac mini",
        Shopping: "Alex's iPhone",
        Travel: "Studio iMac · Offline",
        Work: "Mac mini",
      });
      const old = snapshot.browserProfiles.map((profile) =>
        profile.name === "Work" ? { ...profile, homeRunnerId: null } : profile,
      );
      expect(where({ ...snapshot, browserProfiles: old }).Work).toBe("unopened");
    } finally {
      mock.dispose();
    }
  });

  it("starts on the Home when eligible, then this device, then the first listed", () => {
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
        initial: "Mac mini",
        options: ["Alex's iPhone", "Alex's MacBook Pro", "Mac mini", "Studio iMac", "Studio Mac"],
      });
      expect(choice(null)?.initial).toBe("Mac mini");
      // A device that can't hold profiles is no default, though the reader is at it.
      expect(choice(id("Pixel 7"))?.initial).toBe("Mac mini");
      // Show the destination even when there is only one.
      expect(choice(null, { ...snapshot, browserProfileHomes: [id("Mac mini")] })?.initial).toBe(
        "Mac mini",
      );
      expect(
        choice(id("Studio Mac"), {
          ...snapshot,
          browserProfileHomes: [id("Studio Mac"), id("Studio iMac")],
        })?.initial,
      ).toBe("Studio Mac");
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
        initial: "Mac mini",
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

  it("counts sites with copied data without claiming the sites accepted a sign-in", () => {
    expect(browserSignInCopyResultWords({ copied: 300, skipped: [] })).toEqual({
      summary: "Copied data for 300 sites. You may still need to sign in.",
      note: null,
    });
    expect(browserSignInCopyResultWords({ copied: 0, skipped: [] })).toEqual({
      summary: "No site data to copy.",
      note: null,
    });
  });

  it.each([
    ["no-state", "no data to copy"],
    ["stopped", "sharing stopped"],
    ["chrome-blocked", "blocked by Chrome"],
    ["limit", "sharing limit reached"],
    ["unsupported", "unsupported site data"],
    ["too-large", "too much site data"],
    ["no-chrome", "Chrome unavailable"],
    ["chrome-offline", "Chrome offline"],
    ["choose-source", "source unclear"],
    ["session-closed", "browser closed"],
    ["runtime-outdated", "browser update needed"],
    ["unsupported-operation", "unsupported site data"],
    ["not-allowed", "not allowed"],
    ["site-removed", "sharing removed"],
    ["untrusted detail", "unavailable"],
  ])("explains a skipped site without showing raw reasons (%s)", (reason, words) => {
    expect(
      browserSignInCopyResultWords({
        copied: 0,
        skipped: [{ site: "https://example.test", reason }],
      }),
    ).toEqual({
      summary: "No site data was copied (1 skipped).",
      note: `Skipped example.test (${words}). Sign in on skipped sites if needed.`,
    });
  });

  it("groups sites by refusal and keeps each list short", () => {
    const skipped = ["one", "two", "three", "four"].map((site) => ({
      site: `https://${site}.test`,
      reason: "stopped",
    }));
    skipped.push({ site: "https://other.test", reason: "too-large" });
    expect(browserSignInCopyResultWords({ copied: 1, skipped }).note).toBe(
      "Skipped one.test, two.test, three.test and 1 more (sharing stopped). Skipped other.test (too much site data).",
    );
  });

  it("respects limited Chrome permissions without asking for access to all sites", () => {
    expect(
      browserSignInCopyResultWords({
        copied: 1,
        limitedAccess: ["https://site27.test"],
        skipped: [],
      }),
    ).toEqual({
      summary: "Copied data for 1 site. You may still need to sign in.",
      note: "Chrome has limited access to site27.test. Sign in there if asked.",
    });

    expect(
      browserSignInCopyResultWords({
        copied: 2,
        limitedAccess: ["https://alpha.test", "https://beta.test"],
        skipped: [],
      }),
    ).toEqual({
      summary: "Copied data for 2 sites. You may still need to sign in.",
      note: "Chrome has limited access to alpha.test and beta.test. Sign in there if asked.",
    });
  });
});
