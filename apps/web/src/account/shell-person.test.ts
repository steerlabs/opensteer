import { describe, expect, it } from "vitest";
import { localMachineOwnerEmail, type AuthenticatedUser } from "@opensteer/core";
import { initialsOf, shellPerson } from "./shell-person.js";

function user(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    disabledAt: null,
    displayName: "Sign-in Name",
    email: "tim.jang@example.test",
    emailVerified: true,
    id: "usr_1" as AuthenticatedUser["id"],
    image: null,
    ...overrides,
  };
}
const profile = (name: string | null) => ({ name, accountBacked: true, version: null });
const signedIn = { available: true, status: "signed-in" as const, email: "tim@desktop.test" };

describe("shellPerson", () => {
  it("names the person from the owner profile, then the sign-in, then the email", () => {
    const web = { account: null, desktop: false } as const;
    expect(shellPerson({ ...web, user: user(), ownerProfile: profile("Tim Jang") })?.name).toBe(
      "Tim Jang",
    );
    expect(shellPerson({ ...web, user: user(), ownerProfile: profile(null) })?.name).toBe(
      "Sign-in Name",
    );
    expect(
      shellPerson({ ...web, user: user({ displayName: " " }), ownerProfile: null })?.name,
    ).toBe("tim.jang");
  });

  it("uses the sign-in's picture, else initials", () => {
    const picture = "https://images.example.test/tim.png";
    const withPicture = shellPerson({
      account: null,
      desktop: false,
      user: user({ image: picture }),
      ownerProfile: profile("Tim Jang"),
    });
    expect(withPicture).toMatchObject({ image: picture, initials: "TJ" });
    expect(
      shellPerson({ account: null, desktop: false, user: user(), ownerProfile: null })?.image,
    ).toBeNull();
    expect(initialsOf("alex")).toBe("A");
    expect(initialsOf("Ana María de la Cruz")).toBe("AC");
    expect(initialsOf("  ")).toBe("·");
  });

  it("is nobody for this computer's own owner in a browser", () => {
    expect(
      shellPerson({
        account: null,
        desktop: false,
        user: user({ email: localMachineOwnerEmail, displayName: "You" }),
        ownerProfile: profile(null),
      }),
    ).toBeNull();
    expect(
      shellPerson({ account: null, desktop: false, user: null, ownerProfile: null }),
    ).toBeNull();
  });

  it("in a browser that came through the website, is the Account this Opensteer belongs to", () => {
    const local = user({ email: localMachineOwnerEmail, displayName: "You" });
    const remote = { account: null, desktop: false, sessionSurface: "personal-remote" } as const;
    expect(
      shellPerson({
        ...remote,
        user: local,
        ownerProfile: { ...profile("Tim"), email: "tim@account.test" },
      }),
    ).toMatchObject({ name: "Tim", email: "tim@account.test", initials: "T" });
    // An Account that doesn't send the email yet still shows its name, never "Not signed in".
    expect(shellPerson({ ...remote, user: local, ownerProfile: profile("Tim") })).toMatchObject({
      name: "Tim",
      email: null,
    });
    // The same owner reached on this computer itself stays nobody.
    expect(
      shellPerson({
        ...remote,
        sessionSurface: "canonical",
        user: local,
        ownerProfile: { ...profile("Tim"), email: "tim@account.test" },
      }),
    ).toBeNull();
  });

  it("on the desktop follows the Account: its email, the Home's owner name", () => {
    const local = user({ email: localMachineOwnerEmail, displayName: "You" });
    expect(
      shellPerson({
        account: { ...signedIn, signInProvider: "apple" },
        desktop: true,
        user: local,
        ownerProfile: profile("Tim"),
      }),
    ).toMatchObject({
      name: "Tim",
      email: "tim@desktop.test",
      image: null,
      signInProvider: "apple",
    });
    expect(
      shellPerson({ account: signedIn, desktop: true, user: local, ownerProfile: profile("Tim") })
        ?.signInProvider,
    ).toBeUndefined();
    // Before the owner profile arrives the placeholder owner never shows as "You".
    expect(
      shellPerson({ account: signedIn, desktop: true, user: local, ownerProfile: null })?.name,
    ).toBe("tim");
    for (const status of ["signed-out", "error", "authorizing"] as const)
      expect(
        shellPerson({
          account: { available: true, status },
          desktop: true,
          user: local,
          ownerProfile: profile("Tim"),
        }),
      ).toBeNull();
  });
});
