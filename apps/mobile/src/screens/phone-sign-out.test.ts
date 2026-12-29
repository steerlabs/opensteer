import { screenControlAttached } from "@opensteer/client/integrations";
import type { DeploymentId } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";

const alert = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => ({ Alert: { alert }, Platform: platform }));

const {
  accountSignOutWords,
  confirmPhoneLeaves,
  phoneAgentsWords,
  phoneLeaves,
  phoneLeavesWords,
  signOutOfAccount,
  thisPhoneThere,
} = await import("./phone-sign-out.js");

beforeEach(() => alert.mockClear());

const studio = { computer: "Studio Mac", running: true } as const;

describe("where the agents are while this phone signs out", () => {
  it("says they keep running only where a computer runs them, and nothing it can't know", () => {
    expect(phoneAgentsWords(studio)).toBe("Your agents keep running on Studio Mac.");
    expect(phoneAgentsWords({ computer: "Studio Mac", running: false })).toBe(
      "Your agents stay on Studio Mac.",
    );
    expect(phoneAgentsWords({ computer: "Tim", cloud: true, running: true })).toBe(
      "Your agents keep running on your Cloud Computer.",
    );
    expect(phoneAgentsWords({ computer: null, running: true })).toBe(
      "Your agents keep running on your computer.",
    );
    // A Cloud Computer that is stopped or still being set up runs nothing: nothing is claimed.
    expect(phoneAgentsWords(null)).toBeNull();
  });
});

type Removal = Parameters<typeof accountSignOutWords>[0];
type Input = Parameters<typeof signOutOfAccount>[0];
type Button = { onPress?: () => void; style?: string; text: string };

type SignOutOptions = { continueOpening?: boolean; withdraw?: () => Promise<void> };

/**
 * A client whose account sign-out would take `removal` from this phone. It withdraws what it is
 * handed before the account goes, as the client does.
 */
function account(
  removal: Removal,
  rows: readonly { deploymentId: string; name: string; status: string }[] = [],
) {
  const order: string[] = [];
  const client = {
    accountSignOutRemoves: vi.fn(() => removal),
    countUnsent: () => ({ messages: 0, drafts: 0 }),
    getSnapshot: () => ({ rows }),
    signOutAccount: vi.fn(async (options: SignOutOptions = {}) => {
      await options.withdraw?.();
      order.push("account");
    }),
  };
  const notifications = {
    registration: { signOut: vi.fn(async () => void order.push("notifications")) },
  };
  const input: Input = {
    client: client as unknown as Input["client"],
    notifications,
    cloudIds: new Set<string>(),
  };
  const ran: Promise<void>[] = [];
  const signOut = (over: Partial<Input> = {}) =>
    signOutOfAccount({ ...input, ...over }, (go) => void ran.push(go()));
  return { client, notifications, order, ran, signOut };
}

const work = { deploymentId: "dep_work" as DeploymentId, name: "Work" };

describe("signing this phone out of the account", () => {
  it("signs out at once when nothing goes: a wrong or empty account, or a phone never added", async () => {
    const { order, ran, signOut } = account(null);
    signOut();
    expect(alert).not.toHaveBeenCalled();
    await Promise.all(ran);
    // One sign-out, handed the notifications to withdraw while the account credential holds.
    expect(order).toEqual(["notifications", "account"]);
  });

  it("asks first when this phone leaves the account's Opensteer, and deletes in red", async () => {
    const { order, ran, signOut } = account({ ...work, screen: false }, [
      { deploymentId: "dep_work", name: "Work", status: "connected" },
    ]);
    signOut();
    expect(ran).toEqual([]);
    const [title, detail, buttons] = alert.mock.calls[0] as [string, string, Button[]];
    expect(title).toBe("Sign out of Opensteer on this iPhone?");
    expect(detail).toBe(
      "When Work receives the sign-out request, this iPhone is removed. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Work.",
    );
    expect(buttons.map((button) => [button.text, button.style])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "destructive"],
    ]);
    buttons[1]!.onPress?.();
    await Promise.all(ran);
    expect(order).toEqual(["notifications", "account"]);
  });

  it("keeps everything when the person cancels", () => {
    const { client, ran, signOut } = account(work);
    signOut();
    const [, , buttons] = alert.mock.calls[0] as [string, string, Button[]];
    expect(buttons[0]).toMatchObject({ style: "cancel", text: "Cancel" });
    expect(buttons[0]!.onPress).toBeUndefined();
    expect(ran).toEqual([]);

    expect(client.signOutAccount).not.toHaveBeenCalled();
  });

  it("says what is true about screen control there, and where the agents wait", () => {
    const words = (removal: Removal, agents: Parameters<typeof phoneAgentsWords>[0] = null) =>
      accountSignOutWords(removal, agents, "iPhone")?.detail;
    expect(words({ ...work, screen: true }, { computer: "Work", running: false })).toBe(
      "When Work receives the sign-out request, this iPhone stays listed with screen control only. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents stay on Work.",
    );
    // Its list of devices not read yet: true either way.
    expect(words(work, { computer: "Work", cloud: true, running: true })).toBe(
      "When Work receives the sign-out request, this iPhone stays listed only if screen control is set up. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on your Cloud Computer.",
    );
    expect(accountSignOutWords(null, studio, "iPhone")).toBeNull();
  });

  it("names the agents' computer from the account's rows and Cloud Computers", () => {
    const { signOut } = account(work, [
      { deploymentId: "dep_work", name: "Work", status: "unreachable" },
    ]);
    signOut({ cloudIds: new Set(["dep_work"]) });
    expect((alert.mock.calls[0] as [string, string])[1]).toMatch(
      /Your agents stay on your Cloud Computer\.$/u,
    );
  });

  it("goes on opening a link only when asked to", async () => {
    const { client, ran, signOut } = account(null);
    signOut();
    signOut({ continueOpening: true });
    await Promise.all(ran);
    const options = client.signOutAccount.mock.calls.map(([given]) => given);
    expect(options[0]).not.toHaveProperty("continueOpening");
    expect(options[1]).toMatchObject({ continueOpening: true });
  });

  it("hands the screen a failure that comes before anything awaits as the sign-out's rejection", async () => {
    const { client, ran, signOut } = account(null);
    client.signOutAccount.mockImplementationOnce(() => {
      throw new Error("Couldn't save the leave.");
    });
    expect(() => signOut()).not.toThrow();
    expect(client.signOutAccount).toHaveBeenCalledOnce();
    await expect(ran[0]).rejects.toThrow("Couldn't save the leave.");
  });

  it("signs out without notifications where the app has none", async () => {
    const { client, order, ran, signOut } = account(null);
    signOut({ notifications: null });
    await Promise.all(ran);
    expect(order).toEqual(["account"]);
    expect(client.signOutAccount).toHaveBeenCalledWith({});
  });

  it("warns that Android may need an app restart to finish local profile deletion", async () => {
    platform.OS = "android";
    vi.resetModules();
    try {
      const android = await import("./phone-sign-out.js");
      const words = android.accountSignOutWords(
        { ...work, screen: false },
        { computer: "Work", running: true },
      );
      expect(words).toEqual({
        title: "Sign out of Opensteer on this phone?",
        detail:
          "When Work receives the sign-out request, this phone is removed. Browser profiles kept on this phone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Work.",
        cancel: "Cancel",
        confirm: "Sign out",
        destructive: true,
      });
    } finally {
      platform.OS = "ios";
      vi.resetModules();
    }
  });
});

describe("signing this phone out of one Opensteer", () => {
  const leaves = (phone: { readonly screen?: boolean } | null) =>
    phoneLeavesWords({ name: "Work", phone, agents: studio }, "iPhone");

  it("says what happens to the phone there, true about screen control, and is red", () => {
    expect(leaves({ screen: true })).toEqual({
      title: "Sign out of Work on this iPhone?",
      detail:
        "When Work receives the sign-out request, this iPhone stays listed with screen control only. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Studio Mac.",
      cancel: "Cancel",
      confirm: "Sign out",
      destructive: true,
    });
    expect(leaves({ screen: false }).detail).toBe(
      "When Work receives the sign-out request, this iPhone is removed. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Studio Mac.",
    );
    // Not read yet: it says what is true either way.
    expect(leaves({}).detail).toBe(
      "When Work receives the sign-out request, this iPhone stays listed only if screen control is set up. Browser profiles kept on this iPhone for it are deleted. You may need to restart the app to finish deleting them. Your agents keep running on Studio Mac.",
    );
  });

  it("only forgets the sign-in where this phone isn't one of the devices, and nothing is red", () => {
    expect(leaves(null)).toMatchObject({
      title: "Sign out of Work on this iPhone?",
      detail: "This iPhone forgets its sign-in for Work. Your agents keep running on Studio Mac.",
      confirm: "Sign out",
      destructive: false,
    });
  });

  it("asks in the platform's alert, with the red button only where something is deleted", () => {
    const onSignOut = vi.fn();
    confirmPhoneLeaves({ name: "Work", phone: { screen: false }, agents: null }, onSignOut);
    const [title, detail, buttons] = alert.mock.calls[0] as [
      string,
      string,
      { onPress?: () => void; style?: string; text: string }[],
    ];
    expect(title).toBe("Sign out of Work on this iPhone?");
    expect(detail).toBe(phoneLeaves("iPhone", "Work", false));
    expect(buttons.map((button) => [button.text, button.style])).toEqual([
      ["Cancel", "cancel"],
      ["Sign out", "destructive"],
    ]);
    buttons[1]!.onPress?.();
    expect(onSignOut).toHaveBeenCalledOnce();
  });
});

describe("this phone among an Opensteer's devices", () => {
  const self = { role: "self", runnerId: "rnr_phone", attached: true };
  const screen = { role: "screen", runnerId: "rnr_mac", attached: true };
  const phone = (drivers: readonly object[]) =>
    ({ id: "dev_phone", selfRunnerId: "rnr_phone", drivers }) as unknown as MachineSummary;
  const home = (machines: readonly MachineSummary[]) => ({ machines });
  const enrolled = { state: "enrolled", deploymentId: "dep_work", runnerId: "rnr_phone" };

  it("says what its leave does there, by the rule the leave follows, and nothing before it's read", () => {
    expect(thisPhoneThere(enrolled, "dep_work", home([phone([self, screen])]))).toEqual({
      screen: true,
    });
    expect(thisPhoneThere(enrolled, "dep_work", home([phone([self])]))).toEqual({ screen: false });
    // Not listed yet, listed without its drivers, or that Opensteer not read here: it stays,
    // and nothing is claimed about its screen control.
    expect(thisPhoneThere(enrolled, "dep_work", home([]))).toEqual({});
    expect(
      thisPhoneThere(enrolled, "dep_work", home([{ ...phone([]), drivers: undefined }])),
    ).toEqual({});
    expect(thisPhoneThere(enrolled, "dep_work", undefined)).toEqual({});
    expect(phoneLeavesWords({ name: "Work", phone: {}, agents: null }, "iPhone").detail).toBe(
      phoneLeaves("iPhone", "Work"),
    );
    // Enrolled somewhere else: here it only has a sign-in.
    expect(thisPhoneThere(enrolled, "dep_other", home([phone([self, screen])]))).toBeNull();
    expect(thisPhoneThere(null, "dep_work", home([phone([self, screen])]))).toBeNull();
  });

  it.each([true, false])(
    "distinguishes an offline Mac from a detached one at iPhone sign-out (attached %s)",
    (attached) => {
      const away = {
        ...phone([self, { ...screen, attached }]),
        phoneDisplay: {
          setup: { location: "driver-mac" },
          drivers: [{ attached, online: false, runnerId: "rnr_mac" }],
        },
      } as unknown as MachineSummary;
      expect(screenControlAttached(away)).toBe(attached);
      const there = thisPhoneThere(enrolled, "dep_work", home([away]));
      expect(there).toEqual({ screen: attached });
      const { detail } = phoneLeavesWords({ name: "Work", phone: there, agents: null }, "iPhone");
      expect(detail).toContain(
        attached
          ? "When Work receives the sign-out request, this iPhone stays listed with screen control only."
          : "When Work receives the sign-out request, this iPhone is removed.",
      );
      expect(detail).toContain("restart the app");
    },
  );
});
