import { createId, localMachineOwnerEmail, type AuthenticatedUser } from "@opensteer/core";
import type { DesktopAccountAuthState } from "@opensteer/protocol/desktop";
import { describe, expect, it } from "vitest";
import { footerStatus, initialsOf, shellPerson } from "./shell-person.js";

const signedInAccount: DesktopAccountAuthState["account"] = {
  available: true,
  detail: null,
  identity: {
    email: "tim.jang@example.com",
    issuer: "https://accounts.example.com",
    subject: "acct_1",
  },
  status: "signed-in",
};

const signedOutAccount: DesktopAccountAuthState["account"] = {
  available: true,
  detail: null,
  identity: null,
  status: "signed-out",
};

const hostUser: AuthenticatedUser = {
  disabledAt: null,
  displayName: "Timothy",
  email: "tim.host@example.com",
  emailVerified: true,
  id: createId("user"),
  image: "https://cdn.example.com/tim.png",
};

describe("shellPerson", () => {
  it("uses owner profile name, then user display name, then email local part", () => {
    expect(
      shellPerson({
        account: signedInAccount,
        ownerProfile: { accountBacked: true, name: "Tim Jang", version: "1" },
        user: hostUser,
      }),
    ).toEqual({
      email: "tim.jang@example.com",
      image: "https://cdn.example.com/tim.png",
      initials: "TJ",
      name: "Tim Jang",
    });

    expect(
      shellPerson({
        account: signedInAccount,
        ownerProfile: { accountBacked: true, name: null, version: "1" },
        user: hostUser,
      }),
    ).toMatchObject({
      email: "tim.jang@example.com",
      initials: "T",
      name: "Timothy",
    });

    expect(
      shellPerson({
        account: signedInAccount,
        ownerProfile: null,
        user: null,
      }),
    ).toEqual({
      email: "tim.jang@example.com",
      image: null,
      initials: "TJ",
      name: "tim.jang",
    });
  });

  it("ignores localMachineOwnerEmail and returns null when nobody is signed in", () => {
    expect(
      shellPerson({
        account: signedOutAccount,
        ownerProfile: { accountBacked: false, name: "Owner", version: null },
        user: { ...hostUser, email: localMachineOwnerEmail },
      }),
    ).toBeNull();
  });

  it("computes initials matching web", () => {
    expect(initialsOf("Tim Jang")).toBe("TJ");
    expect(initialsOf("alex")).toBe("A");
    expect(initialsOf("tim.jang")).toBe("TJ");
    expect(initialsOf("   ")).toBe("·");
  });

  it("carries signInProvider when known and omits it otherwise", () => {
    expect(
      shellPerson({
        account: {
          ...signedInAccount,
          identity: { ...signedInAccount.identity!, signInProvider: "google" },
        },
        ownerProfile: null,
        user: null,
      })?.signInProvider,
    ).toBe("google");
    expect(
      shellPerson({
        account: signedInAccount,
        ownerProfile: null,
        user: null,
      })?.signInProvider,
    ).toBeUndefined();
  });
});

describe("footerStatus", () => {
  it("returns null when all is well", () => {
    for (const status of ["connected", "connecting", "signed-in"] as const) {
      expect(
        footerStatus({
          account: signedInAccount,
          row: { kindLabel: "Computer", status },
        }),
      ).toBeNull();
    }
  });

  it("returns Asleep for an unreachable computer, Not responding for a server or Cloud Computer, Offline when offline, and Sign in again when auth fails", () => {
    expect(
      footerStatus({
        account: signedInAccount,
        row: { kindLabel: "Computer", status: "unavailable" },
      }),
    ).toEqual({ label: "Asleep", tone: "muted" });

    expect(
      footerStatus({
        account: signedInAccount,
        row: { kindLabel: "Computer", remoteAccessOff: true, status: "unavailable" },
      }),
    ).toEqual({ label: "Offline", tone: "muted" });

    for (const kindLabel of ["Cloud Computer", "Server"])
      expect(
        footerStatus({ account: signedInAccount, row: { kindLabel, status: "unavailable" } }),
      ).toEqual({ label: "Not responding", tone: "muted" });

    expect(
      footerStatus({
        account: signedInAccount,
        row: { kindLabel: "Cloud Computer", status: "offline" },
      }),
    ).toEqual({ label: "Offline", tone: "muted" });

    expect(
      footerStatus({
        account: signedInAccount,
        row: { kindLabel: "Computer", status: "needs-sign-in" },
      }),
    ).toEqual({ label: "Sign in again", tone: "amber" });

    expect(
      footerStatus({
        account: { available: true, detail: "Expired", identity: null, status: "error" },
        row: { kindLabel: "Computer", status: "connected" },
      }),
    ).toEqual({ label: "Sign in again", tone: "amber" });
  });
});
