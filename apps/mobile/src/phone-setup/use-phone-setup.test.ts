import { expect, it, vi } from "vitest";

const calls = vi.hoisted((): string[] => []);
vi.mock("../navigation-ref.js", () => ({
  resetToDeployment: (id: string) => void calls.push(`home ${id}`),
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: vi.fn(), useNavigation: vi.fn() }));
vi.mock("../iphone-apps/context.js", () => ({
  useIphoneApps: vi.fn(),
  useIphoneAppsState: vi.fn(),
}));
vi.mock("../ui/mobile-client-context.js", () => ({ useHostValue: vi.fn() }));

const { setUpPhoneAgain } = await import("./use-phone-setup.js");

it("sets a removed phone up again from its Home, whatever page was open and however sign-in ends", async () => {
  const controller = { clearRemoved: async () => void calls.push("cleared") };
  const closed = new Error("closed");
  const signIn = async (id: string) => {
    calls.push(`sign in ${id}`);
    throw closed;
  };
  await expect(setUpPhoneAgain(controller as never, { signIn }, "dep")).rejects.toBe(closed);
  // The page left behind was about a device that is gone, so it is left before signing in.
  expect(calls).toEqual(["cleared", "home dep", "sign in dep"]);
});
