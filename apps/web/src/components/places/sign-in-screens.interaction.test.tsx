// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";
import { accountPortalSignInUrl } from "../../portal/account-portal.js";
import { SignInScreen } from "./sign-in-screens.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const copied = vi.hoisted(() => ({ text: [] as string[] }));
vi.mock("@opensteer/shared/clipboard", () => ({
  copyText: vi.fn(async (value: string) => {
    copied.text.push(value);
    return true;
  }),
}));

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  copied.text = [];
  vi.useRealTimers();
});

type Account = DeploymentAccessSnapshot["account"];
const signedOut: Account = { available: true, status: "signed-out" };
const authorizing: Account = { available: true, status: "authorizing" };
const text = () => document.body.textContent ?? "";
function button(label: string) {
  const match = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  );
  if (!match) throw new Error(`Missing ${label} in ${text()}`);
  return match;
}
const click = (label: string) => act(async () => button(label).click());

async function show(account: Account, options: { offline?: boolean; keepUsing?: boolean } = {}) {
  const bridge = {
    cancel: vi.fn(async () => undefined),
    checkDeployments: vi.fn(async () => undefined),
    reopenSignIn: vi.fn(async () => undefined),
    signIn: vi.fn(async () => undefined),
    signInLink: vi.fn(async () => ({ url: "https://account.opensteer.test/sign-in?state=1" })),
  };
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
  const render = (next: Account) =>
    act(async () => root!.render(<SignInScreen account={next} bridge={bridge} {...options} />));
  await render(account);
  return { bridge, render };
}

it("signs in with the provider the person picks, and waits on that provider in the browser", async () => {
  const { bridge, render } = await show(signedOut);
  expect(text()).toContain("Welcome to Opensteer");
  expect(text()).toContain("Already use Opensteer? Sign in with the same account.");
  await click("Continue with Apple");
  expect(bridge.signIn).toHaveBeenCalledExactlyOnceWith({ provider: "apple" });
  await render(authorizing);
  expect(text()).toContain("Continue in your browser");
  expect(text()).toContain("Pick your Apple account there, then come back.");
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Waiting for your browser");
});

it("goes to a company's own sign-in from the quiet link, and says what the browser asks", async () => {
  const { bridge, render } = await show(signedOut);
  await click("Use your company sign-in");
  expect(bridge.signIn).toHaveBeenCalledExactlyOnceWith({ provider: "company" });
  await render(authorizing);
  expect(text()).toContain("Enter your work email there and sign in, then come back.");
  // A browser goes through the website, which hands the same word to the account's sign-in.
  expect(accountPortalSignInUrl("https://app.opensteer.test", "company")).toBe(
    "https://app.opensteer.test/auth/sign-in?provider=company",
  );
});

it("opens the browser's page again, or copies its link, when the browser didn't open", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { bridge } = await show(authorizing);
  expect(text()).toContain("Finish signing in there, then come back.");
  await click("Open again");
  expect(bridge.reopenSignIn).toHaveBeenCalledOnce();
  await click("Copy link");
  expect(bridge.signInLink).toHaveBeenCalledOnce();
  expect(copied.text).toEqual(["https://account.opensteer.test/sign-in?state=1"]);
  expect(button("Copied")).toBeTruthy();
  await act(async () => vi.advanceTimersByTime(2_100));
  expect(button("Copy link")).toBeTruthy();
});

it("says a sign-in that didn't finish in the browser, but not one cancelled here", async () => {
  const { bridge, render } = await show(signedOut);
  await click("Continue with Google");
  await render(authorizing);
  await render(signedOut);
  expect(text()).toContain("Signing in didn’t finish. Try again.");

  await render(authorizing);
  await click("Cancel");
  expect(bridge.cancel).toHaveBeenCalledOnce();
  await render(signedOut);
  expect(text()).not.toContain("didn’t finish");
  expect(button("Continue with Google").disabled).toBe(false);
});

it("asks for the internet first, and checks again when asked", async () => {
  const { bridge } = await show(signedOut, { offline: true });
  expect(text()).toContain("Signing in needs the internet");
  expect(text()).not.toContain("Continue with");
  await click("Try again");
  expect(bridge.checkDeployments).toHaveBeenCalledOnce();
  expect(bridge.signIn).not.toHaveBeenCalled();
});

it("tells a computer with its own Opensteer that signing in keeps it", async () => {
  await show(signedOut, { keepUsing: true });
  expect(text()).toContain("Sign in to keep using Opensteer");
  expect(text()).toContain(
    "Opensteer now works with your account. Nothing on this computer is deleted.",
  );
});
