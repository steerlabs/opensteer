// @vitest-environment happy-dom

import { createId, RunnerIdSchema } from "@opensteer/core";

import { HostClientRequestError, type HostSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { CopyResult } from "../../new-profile.js";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as here from "../../computers/here.js";
import { ShellContext } from "../../app-shell.js";
import { settingsGroups } from "../copy.js";
import { BrowserProfilesSection } from "./browser-profiles.js";

/*
 * How Settings → Browser profiles could mislead or misfire:
 * - the section is missing from what agents can use, or splits Chrome from Passwords;
 * - rename or delete send the wrong command, or delete does not first say what goes with it;
 * - deleting leaves this device's new tabs and links defaulting to the deleted profile;
 * - a Host without rename and delete is offered them anyway;
 * - "Add profile…" elsewhere lands on the page without the name field open.
 */

const roots: Root[] = [];
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
});

describe("Settings → Browser profiles", () => {
  it("sits with the other browser sign-ins", async () => {
    expect(settingsGroups[2].sections).toEqual(["ai", "sign-ins", "plugins", "messaging"]);
    const { page } = await mount();
    expect(rows(page)).toEqual(["Shopping", "Work"]);
  });

  it("says it could not load the profiles, with Try again, instead of an empty list", async () => {
    const { page, retry } = await mount({ unreadable: true, held: false });
    expect(page.textContent).toContain("Couldn't load your browser profiles.");
    expect(page.textContent).not.toContain("No profiles yet");
    expect(rows(page)).toEqual([]);
    const again = [...page.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    );
    await act(async () => again!.click());
    expect(retry).toHaveBeenCalledWith(["browser-profile"]);
  });

  it("keeps the profiles last read, with their controls, under a failed refresh", async () => {
    const { page, retry } = await mount({ unreadable: true });
    expect(page.textContent).toContain(
      "Couldn't refresh your browser profiles. Showing what was last loaded.",
    );
    expect(rows(page)).toEqual(["Shopping", "Work"]);
    const again = [...page.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    );
    await act(async () => again!.click());
    expect(retry).toHaveBeenCalled();
  });

  it("keeps both pending disk erasure states visible without profile actions", async () => {
    const { page, setDeletions } = await mount({
      deletions: [
        {
          profileId: "bpr_deleted_offline",
          computerId: RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888"),
          state: "pending-computer",
        },
        {
          profileId: "bpr_deleted_restart",
          computerId: RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999"),
          state: "pending-restart",
        },
      ],
    });
    expect(page.textContent).toContain("Will be erased when Studio Mac is back online");
    expect(page.textContent).toContain("Erased after Opensteer restarts on Desk Mac");
    expect(rows(page).filter((row) => row.includes("Deleted profile"))).toHaveLength(2);
    expect(page.querySelectorAll('[aria-label^="Manage "]')).toHaveLength(2);
    await setDeletions([]);
    expect(page.textContent).not.toContain("Deleted profile");
  });

  it("opens on a running Home copy and keeps only its latest receipt on the destination", async () => {
    const from = createId("browserProfile");
    const source = {
      id: from,
      name: "Personal",
      homeRunnerId: "rnr_88888888-8888-4888-8888-888888888888",
    };
    const target = {
      id: createId("browserProfile"),
      name: "Work",
      homeRunnerId: "rnr_99999999-9999-4999-8999-999999999999",
    };
    const copy = { id: "cat_one", from, to: target.id, state: "running" } as const;
    const { page, dispatch, setCopies } = await mount({
      profiles: [source, target],
      copies: [copy],
    });
    expect(page.textContent).toContain("Copying sign-ins from Personal (Studio Mac)…");
    expect(button(page, "Manage Work").disabled).toBe(true);
    const settledAt = "2026-12-26T13:52:00.000Z";
    const result = {
      type: "browser.sign-in.copy",
      copied: 2,
      skipped: ["missed", "blocked", "other", "last"].map((name) => ({
        site: `https://${name}.test`,
        reason: "not-allowed" as const,
      })),
    } as const;
    await setCopies([
      { ...copy, state: "done", settledAt, result: { ...result, skipped: [...result.skipped] } },
    ]);
    expect(page.textContent).toContain("for 2 sites");
    expect(page.textContent).toContain(
      new Date(settledAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
    );
    expect(page.textContent).not.toContain("missed.test");
    await click(button(page, "Details"));
    expect(page.textContent).toContain("missed.test");
    expect(page.textContent).toContain("last.test");
    await click(button(page, "Hide details"));
    expect(page.textContent).not.toContain("last.test");
    await click(button(page, "Done"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "browser.sign-in.copy.dismiss", attemptId: copy.id }),
    );
    await setCopies([{ ...copy, id: "cat_next", state: "unknown", settledAt }]);
    expect(page.textContent).toContain("Check the profile before copying again.");
    expect(page.textContent).not.toContain("missed.test");
    await setCopies([]);
    expect(page.textContent).not.toContain("Check the profile");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("keeps a dismissed Home receipt gone when the reply arrives during a later copy", async () => {
    const from = createId("browserProfile");
    const to = createId("browserProfile");
    const { page, dispatch, setCopies } = await mount({
      profiles: [
        { id: from, name: "Shopping", homeRunnerId: null },
        { id: to, name: "Work", homeRunnerId: null },
      ],
    });
    const start = async () => {
      await click(button(page, "Manage Work"));
      await click(menuItem("Copy sign-ins here…"));
      await click(button(page, "Copy sign-ins from"));
      await click(radioMenuItem("Shopping"));
      await click(button(page, "Copy"));
    };
    const first = Promise.withResolvers<unknown>();
    dispatch.mockReturnValueOnce(first.promise as never);
    await start();
    const result = { type: "browser.sign-in.copy" as const, copied: 2, skipped: [] };
    await setCopies([{ id: "cat_first", from, to, state: "done", result }]);
    expect(page.textContent).toContain("for 2 sites");
    await click(button(page, "Done"));
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "browser.sign-in.copy.dismiss", attemptId: "cat_first" }),
    );
    await setCopies([]);
    expect(page.textContent).not.toContain("Copying sign-ins");
    const second = Promise.withResolvers<unknown>();
    dispatch.mockReturnValueOnce(second.promise as never);
    await start();
    await act(async () => first.resolve(result));
    expect(page.textContent).not.toContain("for 2 sites");
    expect(page.textContent).toContain("Copying sign-ins");
    await act(async () => second.resolve({ ...result, copied: 3 }));
    expect(page.textContent).toContain("for 3 sites");
  });

  it.each([
    ["device-stopped", "Agents are stopped on this device."],
    ["device-access-off", "Access is off on this device."],
    ["runner_offline", "Check that both browsers are online."],
    ["conflict", "Couldn’t copy sign-ins. Sign in on the site instead."],
    ["bad_request", "Couldn’t copy sign-ins. Sign in on the site instead."],
    ["chrome-update-required", "Update the Opensteer extension in Chrome"],
    ["cloud-browser-outdated", "This cloud browser needs an update."],
    ["runtime-outdated", "Update Opensteer on that computer"],
    ["cloud-profile-unassigned", "This profile has no cloud browser."],
  ])("restores an earlier refusal on a fresh visit (%s)", async (reason, words) => {
    const to = createId("browserProfile");
    const { page, dispatch } = await mount({
      profiles: [{ id: to, name: "Work", homeRunnerId: null }],
      copies: [{ id: "cat_failed", to, from: createId("browserProfile"), state: "failed", reason }],
    });
    expect(page.textContent).toContain(words);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it("keeps an interrupted site visible and restores the result when dismissal fails", async () => {
    const to = createId("browserProfile");
    const partial = {
      type: "browser.sign-in.copy" as const,
      copied: 1,
      skipped: [],
      storage: [{ site: "https://check.test", reason: "unknown" as const }],
    };
    const { page, dispatch } = await mount({
      profiles: [{ id: to, name: "Work", homeRunnerId: null }],
      copies: [
        {
          id: "cat_partial",
          to,
          from: createId("browserProfile"),
          state: "unknown",
          result: partial,
        },
      ],
    });
    expect(page.textContent).toContain("check.test");
    expect(page.textContent).toContain("before you copy it again");
    dispatch.mockRejectedValueOnce(new Error("private diagnostic"));
    await click(button(page, "Done"));
    expect(page.textContent).toContain("Couldn’t dismiss this result.");
    expect(page.textContent).toContain("check.test");
    expect(page.textContent).not.toContain("private diagnostic");
  });

  it("names a shared computer once while keeping each destination in Copy", async () => {
    const home = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    const { page } = await mount({
      homes: [home],
      profiles: [
        { homeRunnerId: home, id: "bpr_work", name: "Work" },
        { homeRunnerId: home, id: "bpr_shopping", name: "Shopping" },
      ],
    });
    expect(page.textContent?.match(/Desk Mac/g)).toHaveLength(1);
    await click(button(page, "Manage Work"));
    await click(menuItem("Copy sign-ins here…"));
    expect(page.textContent).toContain("Replaces matching sign-ins in Work (Desk Mac).");
    await click(button(page, "Copy sign-ins from"));
    expect(radioMenuItem("Shopping (Desk Mac)")).toBeDefined();
  });

  it("renames a profile in place", async () => {
    const { dispatch, page } = await mount();
    await click(button(page, "Manage Work"));
    await click(menuItem("Rename"));
    const input = page.querySelector<HTMLInputElement>('input[aria-label="New name for Work"]')!;
    await type(input, "Office");
    await click(button(page, "Save"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Office",
        profileId: "bpr_work",
        type: "browser.profile.rename",
      }),
    );
  });

  it("says what deleting takes before it deletes, and stops defaulting to the profile", async () => {
    const { dispatch, hostClient, page } = await mount();
    hostClient.browserPreferences.pickBrowser({ kind: "profile", profileId: "bpr_shopping" });
    await click(button(page, "Manage Shopping"));
    await click(menuItem("Delete…"));
    expect(dispatch).not.toHaveBeenCalled();
    expect(page.querySelector('[aria-label="Delete Shopping"]')?.textContent).toContain(
      "Its sign-ins and site data are erased from this Opensteer. This can’t be undone.",
    );
    await click(button(page, "Delete"));
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "bpr_shopping", type: "browser.profile.delete" }),
    );
    expect(hostClient.browserPreferences.browserChoice).toBeNull();
  });

  it("keeps the choice of another profile when one is deleted", async () => {
    const { hostClient, page } = await mount();
    const work = { kind: "profile", profileId: "bpr_work" } as const;
    hostClient.browserPreferences.pickBrowser(work);
    await click(button(page, "Manage Shopping"));
    await click(menuItem("Delete…"));
    await click(button(page, "Delete"));
    expect(hostClient.browserPreferences.browserChoice).toEqual(work);
  });

  it("lists each device's AI engine sign-in once, to erase and nothing else", async () => {
    const { dispatch, page } = await mount({
      engineSignIns: [
        {
          homeRunnerId: "rnr_99999999-9999-4999-8999-999999999999",
          id: "bpr_engine",
          name: "Harness sign-in",
        },
      ],
    });
    expect(rows(page).filter((row) => row.includes("AI engine sign-in"))).toHaveLength(1);
    expect(page.textContent).not.toContain("Harness sign-in");
    expect(page.querySelector('[aria-label="Manage AI engine sign-in"]')).toBeNull();
    await click(button(page, "Erase AI engine sign-in on Desk Mac"));
    expect(menuItems()).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
    await click(button(page, "Erase sign-in"));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ profileId: "bpr_engine", type: "browser.profile.delete" }),
    );
  });

  it("opens the name field when sent here to add a profile", async () => {
    const { page } = await mount({ path: "/settings/browser-profiles?new" });
    expect(page.querySelector('input[aria-label="New profile name"]')).not.toBeNull();
  });

  it("keeps an unassigned cloud profile deletable, out of Create and both sides of Copy", async () => {
    const mac = RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888");
    const cloud = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    const { page } = await mount({
      cloud: true,
      homes: [cloud, mac],
      placements: [],
      profiles: [
        { homeRunnerId: cloud, id: "bpr_old", name: "Earlier" },
        { homeRunnerId: mac, id: "bpr_mac", name: "Work" },
        { homeRunnerId: mac, id: "bpr_other", name: "Shop" },
      ],
    });
    const old = button(page, "Manage Earlier");
    expect(old.closest(".settings-item")?.textContent).toContain(
      "This Cloud Computer has no browser yet.",
    );
    await click(old);
    expect(menuItems()).toEqual(["Rename", "Delete…"]);
    await click(old);
    await click(button(page, "Manage Work"));
    await click(menuItem("Copy sign-ins here…"));
    await click(button(page, "Copy sign-ins from"));
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Earlier");
    await click(button(page, "Copy sign-ins from"));
    await click(button(page, "New profile"));
    expect(page.textContent).toContain("Create on Studio Mac");
    expect(page.querySelector('button[aria-label="Create on"]')).toBeNull();
    await click(button(page, "With sign-ins from"));
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Earlier");
    const { page: alone } = await mount({ cloud: true, homes: [], placements: [] });
    expect(alone.querySelector(".browser-profile-settings__new")).toBeNull();
    expect(alone.textContent).toContain("This Cloud Computer has no browser yet.");
  });

  it("creates an empty profile by default, including on older Homes", async () => {
    const home = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    for (const canCopy of [true, false]) {
      const { page, dispatch } = await mount({ canCopy, homes: canCopy ? [home] : undefined });
      dispatch.mockResolvedValueOnce({
        type: "browser.profile.create",
        profile: { id: "bpr_new", name: "Cloud" },
      } as never);
      await click(button(page, "New profile"));
      expect(page.querySelector('[aria-label="With sign-ins from"]')?.textContent).toBe(
        canCopy ? "None" : undefined,
      );
      expect(page.textContent?.includes("Create on Desk Mac")).toBe(canCopy);
      await type(page.querySelector("input")!, "Cloud");
      await click(button(page, "Create"));
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "browser.profile.create",
          input: canCopy ? { name: "Cloud", homeRunnerId: home } : { name: "Cloud" },
        }),
      );
      expect(page.querySelector('input[aria-label="New profile name"]')).toBeNull();
    }
  });

  it("shows the local profile’s computer and starts on the Home with room", async () => {
    const cloud = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    const mac = RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888");
    const local = vi.spyOn(here, "useHereId").mockReturnValue("computer-delete");
    try {
      const { page, dispatch } = await mount({
        cloud: true,
        homes: [mac, cloud],
        profiles: [{ homeRunnerId: mac, id: "bpr_work", name: "Work" }],
        placements: [
          {
            kind: "runner",
            runnerId: cloud,
            label: "Cloud Computer",
            runtimeId: null,
            available: true,
            environmentIds: [],
            hostedRoom: 1,
            hosted: { browserId: "main", computerId: cloud, profileId: "bpr_cloud" },
          },
        ],
      });
      expect(button(page, "Manage Work").closest(".settings-item")?.textContent).toContain(
        "Studio Mac",
      );
      await click(button(page, "New profile"));
      expect(button(page, "Create on").textContent).toBe("Cloud Computer");
      expect(button(page, "With sign-ins from").textContent).toBe("None");
      await type(page.querySelector("input")!, "Travel");
      await click(button(page, "Create"));
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: "browser.profile.create",
          input: { name: "Travel", homeRunnerId: cloud },
        }),
      );
    } finally {
      local.mockRestore();
    }
  });

  it("does not redirect a new profile’s sign-ins when the selected computer disappears", async () => {
    const first = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    const second = RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888");
    const { page, dispatch, setProfiles, snapshot } = await mount({ homes: [first, second] });
    await click(button(page, "New profile"));
    await type(page.querySelector("input")!, "Studio");
    await click(button(page, "Create on"));
    await click(radioMenuItem("Desk Mac"));
    await click(button(page, "With sign-ins from"));
    await click(radioMenuItem("Work"));
    expect(button(page, "Create").disabled).toBe(false);
    Object.assign(snapshot, { browserProfileHomes: [second] });
    await setProfiles([...snapshot.browserProfiles]);
    expect(page.textContent).toContain(
      "The computer changed. Choose a source again or select None.",
    );
    expect(button(page, "Create").disabled).toBe(true);
    await act(async () => button(page, "Create").form!.requestSubmit());
    expect(dispatch).not.toHaveBeenCalled();
    await click(button(page, "With sign-ins from"));
    await click(radioMenuItem("None"));
    expect(button(page, "Create").disabled).toBe(false);
  });

  it("copies only to the returned profile and names incomplete sites on its row", async () => {
    const home = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    const other = RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888");
    const { page, dispatch, setProfiles, snapshot } = await mount({ homes: [other, home] });
    const profile = { id: "bpr_new", name: "Cloud", homeRunnerId: home };
    await click(button(page, "New profile"));
    await type(page.querySelector("input")!, profile.name);
    await click(button(page, "Create on"));
    await click(radioMenuItem("Desk Mac"));
    await click(button(page, "With sign-ins from"));
    await click(radioMenuItem("Work"));
    expect(
      page.querySelector('.browser-profile-settings__create [role="status"]')?.textContent,
    ).toBe(
      "Copies cookies and other data for all available sites. Some sites require a new sign-in on each computer.",
    );
    dispatch
      .mockResolvedValueOnce({ type: "browser.profile.create", profile } as never)
      .mockResolvedValueOnce({
        type: "browser.sign-in.copy",
        copied: 2,
        skipped: [],
        storage: [{ site: "https://shop.test", reason: "may-ask-again" }],
      } as never);
    await click(button(page, "Create"));
    expect(dispatch.mock.calls.map(([c]) => c)).toMatchObject([
      { type: "browser.profile.create", input: { name: "Cloud", homeRunnerId: home } },
      { type: "browser.sign-in.copy", from: "bpr_work", to: profile.id },
    ]);
    await setProfiles([...snapshot.browserProfiles, profile]);
    expect(button(page, "Manage Cloud").closest(".settings-item")?.textContent).toContain(
      "shop.test may ask you to sign in again.",
    );
    await click(button(page, "New profile"));
    expect(button(page, "With sign-ins from").textContent).toBe("None");
  });

  it("keeps a creation running across Close and shows a refusal beside New profile", async () => {
    const { page, dispatch } = await mount();
    const reply = Promise.withResolvers<never>();
    dispatch.mockReturnValueOnce(reply.promise);
    await click(button(page, "New profile"));
    await type(page.querySelector("input")!, "Cloud");
    await click(button(page, "Create"));
    await click(button(page, "Close"));
    await click(button(page, "New profile"));
    expect(page.querySelector("input")!.value).toBe("Cloud");
    expect(button(page, "Creating…").disabled).toBe(true);
    await click(button(page, "Close"));
    await act(async () =>
      reply.reject(
        new HostClientRequestError({
          code: "conflict",
          reason: "browser-profile-home-unavailable",
          status: 409,
          message: "private",
        }),
      ),
    );
    expect(page.querySelector("[role=alert]")?.textContent).toContain("computer is online");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("never substitutes a different source or guesses a destination after a lost create", async () => {
    const { page, dispatch, setProfiles, snapshot } = await mount();
    await click(button(page, "New profile"));
    await type(page.querySelector("input")!, "Cloud");
    await click(button(page, "With sign-ins from"));
    await click(radioMenuItem("Work"));
    await setProfiles(snapshot.browserProfiles.filter((p) => p.name !== "Work"));
    expect(button(page, "Create").disabled).toBe(true);
    await click(button(page, "With sign-ins from"));
    await click(radioMenuItem("Shopping"));
    dispatch.mockResolvedValueOnce({ type: "browser.profile.delete" } as never);
    await click(button(page, "Create"));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(button(page, "With sign-ins from").textContent).toBe("Shopping");
  });

  it("shows each Chrome name once and aligns its icon with profile marks", async () => {
    const { page } = await mount({
      chromeSources: ["Chrome on Mac", "Chrome · Work profile", "Home", "Chrome"].map((name) => ({
        id: createId("browserSource"),
        name,
        connected: true,
      })),
    });
    await click(button(page, "New profile"));
    await click(button(page, "With sign-ins from"));
    for (const label of ["Chrome (Mac)", "Chrome, Work profile", "Chrome, Home", "Chrome"]) {
      expect(radioMenuItem(label).querySelector(".picker__check + svg.icon")).not.toBeNull();
    }
    expect(radioMenuItem("None").querySelector(".picker__check + svg.icon")).toBeNull();
  });

  it("keeps the first profile and requires fresh choices after an update refusal", async () => {
    const id = createId("browserSource");
    const { page, dispatch, setProfiles } = await mount({
      profiles: [],
      chromeSources: [{ id, name: "Desk", connected: true }],
    });
    const profile = { id: "bpr_new", name: "Cloud", homeRunnerId: null };
    await click(button(page, "New profile"));
    await type(page.querySelector("input")!, profile.name);
    await click(button(page, "With sign-ins from"));
    await click(radioMenuItem("Chrome, Desk"));
    expect(
      page.querySelector('.browser-profile-settings__create [role="status"]')?.textContent,
    ).toBe(
      "Copies cookies for all sites Chrome can share. Some sites require a new sign-in on each computer.",
    );
    dispatch
      .mockResolvedValueOnce({ type: "browser.profile.create", profile } as never)
      .mockRejectedValueOnce(
        new HostClientRequestError({
          code: "conflict",
          reason: "cloud-browser-outdated",
          message: "private",
          status: 409,
        }),
      );
    await click(button(page, "Create"));
    await setProfiles([profile]);
    const row = button(page, "Manage Cloud").closest<HTMLElement>(".settings-item")!;
    expect(row.querySelector('[role="alert"]')?.textContent).toBe(
      "This cloud browser needs an update. For now, sign in on the site.",
    );
    expect(row.textContent).not.toContain("private");
    dispatch.mockResolvedValueOnce({
      type: "browser.sign-in.copy",
      copied: 1,
      skipped: [],
    } as never);
    expect(row.textContent).not.toContain("Retry copy");
    await click(button(row, "Manage Cloud"));
    await click(menuItem("Copy sign-ins here…"));
    expect(button(row, "Copy").disabled).toBe(true);
    await click(button(row, "Copy sign-ins from"));
    await click(radioMenuItem("Chrome, Desk"));
    await click(button(row, "Copy"));
    const copy = { type: "browser.sign-in.copy", from: id, to: profile.id };
    expect(dispatch.mock.calls.map(([c]) => c)).toMatchObject([
      { type: "browser.profile.create" },
      copy,
      copy,
    ]);
    expect(row.textContent).toContain("Copied data for 1 site. You may still need to sign in.");
  });

  it.each([
    ["runner_offline", "device-stopped", 503, "Agents are stopped on this device."],
    ["forbidden", "device-access-off", 403, "Access is off on this device."],
    ["runner_offline", "runner_offline", 503, "Check that both browsers are online."],
    ["conflict", "conflict", 409, "Couldn’t copy sign-ins. Sign in on the site instead."],
    ["bad_request", "bad_request", 400, "Couldn’t copy sign-ins. Sign in on the site instead."],
    ["forbidden", "presence-cancelled", 403, "Copy cancelled."],
    ["conflict", "outcome-unknown", 409, "Check the profile before copying again."],
  ] as const)(
    "does not expose private failures or invite a repeat (%s / %s)",
    async (code, reason, status, words) => {
      const { page, dispatch } = await mount();
      dispatch.mockRejectedValueOnce(
        new HostClientRequestError({ code, reason, status, message: "hidden host text" }),
      );
      await click(button(page, "Manage Work"));
      await click(menuItem("Copy sign-ins here…"));
      await click(button(page, "Copy sign-ins from"));
      await click(radioMenuItem("Shopping"));
      await click(button(page, "Copy"));
      expect(page.textContent).toContain(words);
      expect(page.textContent).not.toContain("hidden host text");
      expect(page.textContent).not.toContain("Retry copy");
      expect(dispatch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["route-changed", "Chrome needs to reconnect."],
    ["update-required", "Chrome’s Opensteer extension needs an update."],
  ] as const)(
    "says why Chrome is absent without offering Copy (%s)",
    async (reconnectReason, words) => {
      const { page } = await mount({
        profiles: [{ homeRunnerId: null, id: "bpr_work", name: "Work" }],
        chromeSources: [
          { id: createId("browserSource"), name: "Mac", connected: false, reconnectReason },
        ],
      });
      await click(button(page, "Manage Work"));
      expect(menuItems()).toEqual(["Rename", "Delete…"]);
      expect(document.querySelector('[role="menu"]')?.textContent).toContain(words);
    },
  );

  it("only reopens the named browser after confirming unsaved work and disables a second update", async () => {
    const page = document.createElement("div");
    document.body.append(page);
    const root = createRoot(page);
    roots.push(root);
    const reopen = vi.fn();
    const paint = async (pending: boolean) => {
      await act(async () =>
        root.render(
          <CopyResult
            result={{ to: "profile", error: "Outdated", update: { name: "Work", pending, reopen } }}
          />,
        ),
      );
    };
    await paint(false);
    await click(button(page, "Update…"));
    expect(page.textContent).toContain("Reopening Work may discard unsaved form entries.");
    await click(button(page, "Cancel"));
    expect(reopen).not.toHaveBeenCalled();
    await click(button(page, "Update…"));
    await click(button(page, "Update and reopen"));
    expect(reopen).toHaveBeenCalledTimes(1);
    await paint(true);
    expect(button(page, "Updating…").disabled).toBe(true);
    await click(button(page, "Updating…"));
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(page.textContent).not.toContain("Retry copy");
  });

  it("offers no copy with only the current profile and an offline Chrome", async () => {
    const { page } = await mount({
      profiles: [{ homeRunnerId: null, id: "bpr_work", name: "Work" }],
      chromeSources: [{ id: createId("browserSource"), name: "Chrome", connected: false }],
    });
    await click(button(page, "Manage Work"));
    expect(menuItems()).toEqual(["Rename", "Delete…"]);
    expect(document.querySelector('[role="menu"]')?.textContent).toContain("Chrome is offline.");
  });

  it("fixes the destination to the chosen row and warns about every site before replacing sign-ins", async () => {
    const cloudRunnerId = RunnerIdSchema.parse("rnr_77777777-7777-4777-8777-777777777777");
    const macRunnerId = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    const { dispatch, page } = await mount({
      profiles: [
        { homeRunnerId: macRunnerId, id: "bpr_mac", name: "Mac" },
        { homeRunnerId: cloudRunnerId, id: "bpr_cloud", name: "Cloud" },
      ],
      placements: [
        {
          kind: "runner",
          runnerId: cloudRunnerId,
          label: "Cloud",
          runtimeId: null,
          available: true,
          environmentIds: [],
          hosted: { browserId: "main", computerId: cloudRunnerId, profileId: "bpr_cloud" },
        },
      ],
    });
    dispatch.mockResolvedValueOnce({
      type: "browser.sign-in.copy",
      copied: 4,
      skipped: [{ site: "https://127.0.0.1", reason: "not-allowed" }],
    } as never);

    await click(button(page, "Manage Cloud"));
    await click(menuItem("Copy sign-ins here…"));

    // Uses the app's own menu controls, never bare browser <select> elements.
    expect(page.querySelectorAll(".browser-profile-settings__copy select")).toHaveLength(0);
    const fromTrigger = button(page, "Copy sign-ins from");
    expect(fromTrigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(fromTrigger.textContent).toBe("Choose…");
    expect(page.querySelector('[aria-label="Copy sign-ins to"]')).toBeNull();
    expect(button(page, "Copy").disabled).toBe(true);
    await click(fromTrigger);
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Cloud");
    await click(radioMenuItem("Mac (Desk Mac)"));
    expect(page.textContent).toContain(
      "Copies cookies and other data for all available sites. Some sites require a new sign-in on each computer. Replaces matching sign-ins in Cloud.",
    );
    expect(dispatch).not.toHaveBeenCalled();
    // No per-site picker or checkboxes.
    expect(page.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

    await click(button(page, "Copy"));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "browser.sign-in.copy",
        from: "bpr_mac",
        to: "bpr_cloud",
      }),
    );
    expect("sites" in (dispatch.mock.calls[0]![0] as Record<string, unknown>)).toBe(false);
    expect(page.textContent).toContain(
      "Copied data for 4 sites (1 skipped). You may still need to sign in.",
    );
    expect(page.querySelector('form[aria-label="Copy sign-ins"]')).toBeNull();
    expect(button(page, "Done")).toBeDefined();
    expect(page.textContent).toContain("Skipped 127.0.0.1 (not allowed).");
    await click(button(page, "Done"));
    expect(page.textContent).not.toContain("Copied data for 4 sites");
  });

  it("shows storage details (unknown, open in target, may-ask-again, and copied=0 with storage), renames Cancel to Close while copying, refuses missing receipts, and never silently redirects selections", async () => {
    const cloudRunnerId = RunnerIdSchema.parse("rnr_77777777-7777-4777-8777-777777777777");
    const macRunnerId = RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999");
    const otherRunnerId = RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888");
    const { dispatch, page, setProfiles, snapshot } = await mount({
      profiles: [
        { homeRunnerId: macRunnerId, id: "bpr_mac", name: "Mac" },
        { homeRunnerId: cloudRunnerId, id: "bpr_cloud", name: "Cloud" },
        { homeRunnerId: otherRunnerId, id: "bpr_studio", name: "Studio" },
      ],
      placements: [
        {
          kind: "runner",
          runnerId: cloudRunnerId,
          label: "Cloud",
          runtimeId: null,
          available: true,
          environmentIds: [],
          hosted: { browserId: "main", computerId: cloudRunnerId, profileId: "bpr_cloud" },
        },
      ],
    });

    await click(button(page, "Manage Studio"));
    await click(menuItem("Copy sign-ins here…"));
    const from = button(page, "Copy sign-ins from");
    expect(from.textContent).toBe("Choose…");
    await click(from);
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain(
      "Studio (Studio Mac)",
    );
    await click(radioMenuItem("Cloud"));
    const before = [...snapshot.browserProfiles];
    await setProfiles(before.filter((p) => p.id !== "bpr_cloud"));
    expect(button(page, "Copy").disabled).toBe(true);
    expect(page.textContent).toContain("Choose another source.");
    expect(dispatch).not.toHaveBeenCalled();
    await click(button(page, "Cancel"));
    await setProfiles(before);

    // Select Mac → Cloud; pending state labels the secondary button "Close".
    const deferred = Promise.withResolvers<unknown>();
    dispatch.mockReturnValueOnce(deferred.promise as never);
    const start = async () => {
      await click(button(page, "Manage Cloud"));
      await click(menuItem("Copy sign-ins here…"));
      await click(button(page, "Copy sign-ins from"));
      await click(radioMenuItem("Mac (Desk Mac)"));
      await click(button(page, "Copy"));
    };
    await start();
    await click(button(page, "Close"));
    expect(button(page, "Manage Cloud").disabled).toBe(true);
    expect(page.querySelector('[role="status"]')?.textContent).toContain("Copying sign-ins…");

    // Resolve with rich storage issues (unknown, open singular, may-ask-again >3 sites).
    await act(async () => {
      deferred.resolve({
        type: "browser.sign-in.copy",
        copied: 5,
        skipped: [],
        storage: [
          { site: "https://x.com", reason: "unknown" },
          { site: "https://mail.google.com", reason: "open" },
          { site: "https://a.com", reason: "may-ask-again" },
          { site: "https://b.com", reason: "may-ask-again" },
          { site: "https://c.com", reason: "may-ask-again" },
          { site: "https://d.com", reason: "may-ask-again" },
        ],
      });
      await Promise.resolve();
    });
    expect(page.textContent).toContain("Copied data for 5 sites. You may still need to sign in.");
    expect(page.textContent).toContain(
      "We can’t tell whether everything came over for x.com. Check it before you copy it again.",
    );
    expect(page.textContent).toContain(
      "mail.google.com is already open in Cloud. Save your work before reloading.",
    );
    expect(page.textContent).toContain(
      "a.com, b.com, c.com and 1 more may ask you to sign in again.",
    );
    expect(page.textContent).not.toContain("Some sites may ask you to sign in again.");

    // copied === 0 with storage never says "No site data to copy" — surfaces honest summary + note.
    dispatch.mockResolvedValueOnce({
      type: "browser.sign-in.copy",
      copied: 0,
      skipped: [],
      storage: [{ site: "https://history-only.test", reason: "unknown" }],
    } as never);
    await start();
    expect(page.textContent).toContain("Some site data may not have come over.");
    expect(page.textContent).not.toContain("No site data to copy.");
    expect(page.textContent).not.toContain("No site data was copied");
    expect(page.textContent).toContain(
      "We can’t tell whether everything came over for history-only.test. Check it before you copy it again.",
    );

    // copied === 0 with open storage + skipped sites keeps "(1 skipped)" on the storage summary.
    dispatch.mockResolvedValueOnce({
      type: "browser.sign-in.copy",
      copied: 0,
      skipped: [{ site: "https://127.0.0.1", reason: "not-allowed" }],
      storage: [
        { site: "https://one.test", reason: "open" },
        { site: "https://two.test", reason: "open" },
      ],
    } as never);
    await start();
    expect(page.textContent).toContain("Some site data may not have come over (1 skipped).");
    expect(page.textContent).toContain(
      "one.test and two.test are already open in Cloud. Save your work before reloading.",
    );
    expect(page.textContent).toContain("Skipped 127.0.0.1 (not allowed).");

    // Absent/mismatched command receipt surfaces an error instead of a fake success message.
    dispatch.mockResolvedValueOnce(undefined as never);
    await start();
    expect(page.textContent).toContain("Couldn’t confirm the sign-ins were copied.");
    expect(page.textContent).not.toContain("Sign-ins copied.");

    expect(page.textContent).toContain("Check the profile before copying again.");
    expect(page.querySelector('form[aria-label="Copy sign-ins"]')).toBeNull();

    // Removing the destination closes its form. No other profile inherits it.
    await setProfiles(snapshot.browserProfiles.filter((p) => p.id !== "bpr_cloud"));
    expect(page.querySelector('form[aria-label="Copy sign-ins"]')).toBeNull();
  });

  it("shows which browsers are kept from agents", async () => {
    const { page } = await mount({
      profiles: [
        { id: createId("browserProfile"), homeRunnerId: null, name: "Work", keptFromAgents: true },
        { id: createId("browserProfile"), homeRunnerId: null, name: "Other" },
      ],
    });
    expect(page.textContent?.split("Kept from agents until you give it to one.")).toHaveLength(2);
  });

  it("names the agent that can use copied sign-ins without approval before Copy", async () => {
    const profileId = createId("browserProfile");
    const connectionId = createId("agentConnection");
    const { page, hostClient } = await mount({
      profiles: [
        { id: profileId, homeRunnerId: null, name: "Work", madeFor: connectionId },
        { id: createId("browserProfile"), homeRunnerId: null, name: "Other" },
      ],
    });
    vi.spyOn(hostClient, "getAccess").mockResolvedValue({
      devices: [],
      plugins: [],
      reach: {
        devices: [],
        browsers: [
          {
            profileId,
            tasks: true,
            agents: [{ name: "Helper", connectionId, everything: false }],
            withoutAsking: [connectionId],
          },
        ],
      },
    });
    await click(button(page, "Manage Work"));
    await click(menuItem("Copy sign-ins here…"));
    await vi.waitFor(() =>
      expect(page.textContent).toContain(
        "“Helper” can use these sign-ins without Opensteer asking.",
      ),
    );
  });

  it("lists connected Chromes in From, copies into the target profile, maps refusals and limited access plainly, and hides Copy sign-ins here… when unsupported", async () => {
    const chromeId = createId("browserSource");
    const offlineChromeId = createId("browserSource");
    const longChromeName = "Everyday Chrome on Very Long Studio Mac Profile Name";
    const { dispatch, page } = await mount({
      profiles: [{ homeRunnerId: null, id: "bpr_work", name: "Work" }],
      chromeSources: [
        { id: chromeId, name: longChromeName, connected: true },
        { id: offlineChromeId, name: "Laptop Chrome", connected: false },
      ],
    });
    dispatch.mockResolvedValueOnce({
      type: "browser.sign-in.copy",
      copied: 1,
      skipped: [],
      limitedAccess: ["https://site27.test"],
    } as never);

    await click(button(page, "Manage Work"));
    await click(menuItem("Copy sign-ins here…"));
    await act(async () => {
      await Promise.resolve();
    });

    await click(button(page, "Copy sign-ins from"));
    expect(page.querySelector('[aria-label="Copy sign-ins to"]')).toBeNull();
    expect(button(page, "Copy").disabled).toBe(true);
    const offlineOption = radioMenuItem("Laptop Chrome (offline)");
    expect(offlineOption.disabled).toBe(true);
    // Escape closes only the open picker menu, keeping the Copy sign-ins form open.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelectorAll('[role="menuitemradio"]')).toHaveLength(0);
    expect(page.querySelector('form[aria-label="Copy sign-ins"]')).not.toBeNull();

    await click(button(page, "Copy sign-ins from"));
    await click(radioMenuItem(longChromeName));
    expect(button(page, "Copy sign-ins from").title).toBe(longChromeName);
    expect(page.textContent).toContain(
      "Copies cookies for all sites Chrome can share. Some sites require a new sign-in on each computer. Replaces matching sign-ins in Work.",
    );
    await click(button(page, "Copy"));
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "browser.sign-in.copy",
        from: chromeId,
        to: "bpr_work",
      }),
    );
    expect(page.textContent).toContain("Copied data for 1 site. You may still need to sign in.");
    expect(page.textContent).toContain(
      "Chrome has limited access to site27.test. Sign in there if asked.",
    );

    const start = async () => {
      await click(button(page, "Manage Work"));
      await click(menuItem("Copy sign-ins here…"));
      await click(button(page, "Copy sign-ins from"));
      await click(radioMenuItem(longChromeName));
      await click(button(page, "Copy"));
      expect(page.querySelector('form[aria-label="Copy sign-ins"]')).toBeNull();
    };
    // Mapped refusals render plain sentences, never raw Host error text.
    dispatch.mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "RAW_HOST_TEXT_SHOULD_NOT_APPEAR",
        reason: "chrome-update-required",
        status: 409,
      }),
    );
    await start();
    expect(page.textContent).toContain(
      "Not copied. Update the Opensteer extension in Chrome, then copy again.",
    );
    expect(page.textContent).not.toContain("RAW_HOST_TEXT_SHOULD_NOT_APPEAR");

    dispatch.mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "RAW_CLOUD_TEXT_SHOULD_NOT_APPEAR",
        reason: "cloud-browser-outdated",
        status: 409,
      }),
    );
    await start();
    expect(page.textContent).toContain(
      "This cloud browser needs an update. For now, sign in on the site.",
    );
    expect(page.textContent).not.toContain("RAW_CLOUD_TEXT_SHOULD_NOT_APPEAR");

    // A Host without browser-sign-in-copy-v1 omits "Copy sign-ins here…" from the menu.
    const { page: older } = await mount({ canCopy: false });
    await click(button(older, "Manage Work"));
    expect(menuItems()).toEqual(["Rename", "Delete…"]);
  });
});

it("waits visibly for the selected computer and sends a versioned choice only when confirmed", async () => {
  const deviceId = createId("device");
  const browserExit = {
    browserId: "browser",
    version: 4,
    appliedVersion: null,
    mutable: true,
    health: "asleep" as const,
    selected: { kind: "device" as const, deviceId, revision: 6 },
    devices: [{ deviceId, revision: 6, enabled: true, online: false, up: false }],
  };
  const { page, dispatch } = await mount({ browserExit });
  expect(page.textContent).toContain("is asleep");
  expect(page.textContent).not.toContain("Your other cloud browsers");
  const select = page.querySelector<HTMLSelectElement>('select[aria-label="Cloud Browser exit"]')!;
  expect(select.value).toBe(deviceId);
  await act(async () => {
    select.value = "managed";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => button(page, "Change exit").click());
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "browser.exit.set",
      expectedVersion: 4,
      browserId: "browser",
      setting: { kind: "proxy", source: "managed" },
    }),
  );
});

it("says that there is no room, and offers to create only while there is", async () => {
  const computerId = RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888");
  const full: HostSnapshot["browserPlacements"] = [
    {
      kind: "runner",
      runnerId: computerId,
      label: "Cloud",
      runtimeId: null,
      available: true,
      environmentIds: [],
      hosted: { browserId: "main", computerId, profileId: "bpr_work" },
    },
  ];
  const words = "This Cloud Computer has room for one browser profile.";
  const form = async (hostedRoom?: number) => {
    const { page, dispatch } = await mount({
      path: "/settings/browser-profiles?new",
      placements: [{ ...full[0]!, hostedRoom }],
      homes: [computerId],
    });
    const field = page.querySelector<HTMLInputElement>('input[aria-label="New profile name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "Shop",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return { page, dispatch, create: button(page, "Create") as HTMLButtonElement };
  };
  const fullList = await mount({ placements: full, homes: [computerId] });
  expect(fullList.page.textContent).toContain(words);
  expect(fullList.page.querySelector(".browser-profile-settings__new")).toBeNull();
  const none = await form(0);
  expect(none.page.textContent).toContain(words);
  expect(none.create.disabled).toBe(true);
  await act(async () => none.create.form!.requestSubmit());
  expect(none.dispatch).not.toHaveBeenCalled();
  const room = await form(1);
  expect(room.page.textContent).not.toContain(words);
  expect(room.create.disabled).toBe(false);
});

it("says what the other cloud browsers use, and why one of them cannot open", async () => {
  const deviceId = createId("device");
  const computerId = createId("runner");
  const browserExit = (selected: NonNullable<HostSnapshot["browserExit"]>["selected"]) => ({
    browserId: "main",
    version: 1,
    appliedVersion: null,
    mutable: true,
    health: "asleep" as const,
    selected,
    devices: [{ deviceId, revision: 1, enabled: true, online: false, up: false }],
  });
  const placements: HostSnapshot["browserPlacements"] = [
    {
      kind: "runner",
      runnerId: computerId,
      label: "Cloud",
      runtimeId: null,
      available: true,
      environmentIds: [],
      hosted: { browserId: "main", computerId, profileId: "bpr_work" },
      hostedOthers: [
        { browserId: "two", computerId, profileId: "bpr_shopping", missing: "unlisted" },
      ],
    },
  ];
  const words = "Your other cloud browsers use the managed connection.";
  const { page } = await mount({
    browserExit: browserExit({ kind: "device", deviceId, revision: 1 }),
    placements,
  });
  expect(page.textContent).toContain(words);
  const row = (name: string) =>
    [...page.querySelectorAll("li, .card__row")].find((entry) => entry.textContent?.includes(name));
  expect(row("Shopping")?.textContent).toContain("This cloud browser isn’t available right now.");
  expect(row("Work")?.textContent).not.toContain("available right now");
  await click(button(page, "Manage Work"));
  expect(menuItems()).toEqual(["Rename"]);
  // With the managed connection for all of them there is nothing to say.
  const { page: managed } = await mount({
    browserExit: browserExit({ kind: "proxy", source: "managed" }),
    placements,
  });
  expect(managed.textContent).not.toContain(words);
});

it("expires a disconnected viewer’s proof and warns before restarting a live browser", async () => {
  vi.useFakeTimers();
  try {
    const deviceId = createId("device");
    const selected = { kind: "device" as const, deviceId, revision: 1 };
    const { page, dispatch } = await mount({
      browserExit: {
        browserId: "browser",
        version: 2,
        selected,
        appliedVersion: 6,
        mutable: false,
        restartRequired: true,
        devices: [{ deviceId, revision: 1, enabled: true, up: true, online: true }],
        health: "carrying",
        observation: {
          intended: selected,
          version: 6,
          applied: selected,
          generation: "run",
          verified: true,
          expiresAt: Date.now() + 1000,
          unconfirmed: false,
          removed: false,
        },
      },
    });
    expect(page.textContent).toContain("is carrying browser traffic");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(page.textContent).not.toContain("is carrying browser traffic");
    expect(page.textContent).toContain("Unsaved page changes will be lost");
    const choice = page.querySelector<HTMLSelectElement>(
      'select[aria-label="Cloud Browser exit"]',
    )!;
    await act(async () => {
      choice.value = "managed";
      choice.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => button(page, "Restart and change exit").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "browser.exit.set",
        expectedVersion: 2,
        applyNow: true,
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("distinguishes the next selection from the current route during hand-back", async () => {
  const deviceId = createId("device");
  const selected = { kind: "device" as const, deviceId, revision: 1 };
  const { page } = await mount({
    browserExit: {
      browserId: "browser",
      version: 2,
      selected,
      appliedVersion: 5,
      mutable: false,
      switching: true,
      devices: [{ deviceId, revision: 1, enabled: true, up: true, online: true }],
      health: "waiting",
      observation: {
        intended: selected,
        version: 6,
        applied: { kind: "proxy", source: "managed" },
        generation: "run",
        verified: false,
        expiresAt: null,
        unconfirmed: false,
        removed: false,
      },
    },
  });
  expect(page.textContent).toContain("Switching to Your computer");
  expect(page.textContent).toContain("current browser’s route is Managed connection");
  expect(page.textContent).not.toContain("is carrying");
  expect(
    page.querySelector<HTMLSelectElement>('select[aria-label="Cloud Browser exit"]')?.disabled,
  ).toBe(true);
});

async function mount(
  input: {
    readonly cloud?: boolean;
    readonly canCopy?: boolean;
    readonly path?: string;
    readonly deletions?: HostSnapshot["browserProfileDeletions"];
    readonly browserExit?: HostSnapshot["browserExit"];
    readonly placements?: HostSnapshot["browserPlacements"];
    readonly homes?: HostSnapshot["browserProfileHomes"];
    readonly copies?: HostSnapshot["browserSignInCopies"];
    readonly profiles?: HostSnapshot["browserProfiles"];
    readonly engineSignIns?: HostSnapshot["engineSignInProfiles"];
    readonly chromeSources?: readonly {
      readonly id: string;
      readonly name: string;
      readonly connected: boolean;
      readonly reconnectReason?: "update-required" | "route-changed";
    }[];
    readonly unreadable?: boolean;
    /** Whether a complete inventory of the profiles was read before the failure. */
    readonly held?: boolean;
  } = {},
) {
  const hostClient = new MockHostClient({ latencyMs: 0 });
  const retry = vi.fn();
  if (input.unreadable) {
    const held = hostClient.getSnapshot();
    vi.spyOn(hostClient, "getSnapshot").mockReturnValue({
      ...held,
      unreadableResources: ["browser-profile"],
      ...(input.held === false
        ? { loadedResources: held.loadedResources.filter((kind) => kind !== "browser-profile") }
        : {}),
    });
    Object.assign(hostClient, { retryResources: retry });
  }
  // Each command's effect on the snapshot is the client's, covered with its patches.
  const dispatch = vi.spyOn(hostClient, "dispatch").mockResolvedValue(undefined as never);
  const origRpc = hostClient.rpc;
  Object.defineProperty(hostClient, "rpc", {
    configurable: true,
    value: new Proxy(origRpc, {
      get(target, prop, receiver) {
        if (prop === "browser.sources.get") {
          return async () => ({
            ok: true as const,
            data: {
              extensionDirectory: "/tmp/ext",
              sites: [],
              sources: (input.chromeSources ?? []).map((source) => ({
                connected: source.connected,
                reconnectReason: source.reconnectReason,
                createdAt: "2026-12-24T00:00:00.000Z",
                id: source.id as never,
                lastSeenAt: null,
                name: source.name,
              })),
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    }),
  });
  const base = hostClient.getSnapshot();
  const snapshot = {
    ...base,
    identityConfig: input.cloud
      ? { ...base.identityConfig!, homeKind: "cloud-computer" as const }
      : base.identityConfig,
    browserSignInCopyAvailable: input.canCopy ?? true,
    browserProfileDeletions: input.deletions,
    engineSignInProfiles: input.engineSignIns,
    browserExit: input.browserExit,
    browserPlacements: input.placements ?? base.browserPlacements,
    browserProfileHomes: input.homes,
    machines: [
      {
        ...base.machines[0]!,
        id: "computer-delete",
        selfRunnerId: RunnerIdSchema.parse("rnr_88888888-8888-4888-8888-888888888888"),
        name: "Studio Mac",
        kind: "computer",
        status: "offline",
      },
      {
        ...base.machines[0]!,
        id: "restart-device",
        selfRunnerId: RunnerIdSchema.parse("rnr_99999999-9999-4999-8999-999999999999"),
        name: input.cloud ? "Cloud Computer" : "Desk Mac",
        kind: input.cloud ? "home" : "computer",
        status: "online",
      },
    ],
    browserSignInCopies: input.copies ?? [],
    browserProfiles: input.profiles ?? [
      { homeRunnerId: null, id: "bpr_work", name: "Work" },
      { homeRunnerId: null, id: "bpr_shopping", name: "Shopping" },
    ],
  } satisfies HostSnapshot;
  const liveSnapshot = snapshot;
  if (input.browserExit) vi.spyOn(hostClient, "getSnapshot").mockImplementation(() => liveSnapshot);
  const context = { hostClient, snapshot } as unknown as ShellContext;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const paint = () =>
    root.render(
      <MemoryRouter initialEntries={[input.path ?? "/settings/browser-profiles"]}>
        <Routes>
          <Route
            element={
              <ShellContext value={context}>
                <Outlet />
              </ShellContext>
            }
          >
            <Route element={<BrowserProfilesSection />} path="settings/browser-profiles" />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  await act(async () => paint());
  return {
    async setDeletions(deletions: HostSnapshot["browserProfileDeletions"]) {
      snapshot.browserProfileDeletions = deletions;
      await act(async () => paint());
    },
    async setCopies(copies: NonNullable<HostSnapshot["browserSignInCopies"]>) {
      snapshot.browserSignInCopies = copies;
      await act(async () => paint());
    },
    async setProfiles(profiles: HostSnapshot["browserProfiles"]) {
      snapshot.browserProfiles = profiles;
      await act(async () => paint());
    },
    dispatch,
    hostClient,
    page: container,
    retry,
    snapshot,
  };
}

function rows(page: HTMLElement): readonly string[] {
  return [...page.querySelectorAll(".settings-item .card__row-body")].map((row) =>
    [...row.children].map((part) => part.textContent).join(" "),
  );
}

function button(page: HTMLElement, label: string): HTMLButtonElement {
  const match = [...page.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent === label,
  );
  if (!(match instanceof HTMLButtonElement)) throw new Error(`Missing button ${label}`);
  return match;
}

function menuItems(): readonly string[] {
  return [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? "");
}

function menuItem(label: string): HTMLElement {
  const match = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent === label,
  );
  if (!match) throw new Error(`Missing menu item ${label}: ${menuItems().join(", ")}`);
  return match;
}

function radioMenuItem(label: string): HTMLButtonElement {
  const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  const match = items.find((item) => item.title === label);
  if (!match) {
    throw new Error(
      `Missing radio menu item ${label}: ${items.map((item) => item.textContent).join(", ")}`,
    );
  }
  return match;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
