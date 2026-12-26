// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MockHostClient } from "@opensteer/client/mock";
import {
  signTestDiscoveryEnvelope,
  testHostAuthorityKeys,
  testHostDescriptor,
} from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { rpcFailure } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserAccount, SignInAgain } from "./browser-account.js";
import { useSignOutRequest } from "./places/place-account.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Screen() {
  const requestSignOut = useSignOutRequest();
  return (
    <button disabled={!requestSignOut} onClick={() => requestSignOut?.()} type="button">
      Sign out…
    </button>
  );
}

/** The Connect address the website opens this Opensteer at, and this Opensteer's own address. */
const connectAddress = "https://connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test/";
const ownAddress = "https://alex.opensteer.cloud/";

async function show(portalOrigin: string | null, address = connectAddress) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(address);
  const client = new MockHostClient({
    latencyMs: 0,
    ...(portalOrigin ? { portalOrigin } : {}),
  });
  await client.load();
  const submitted: { action: string; method: string }[] = [];
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
    this: HTMLFormElement,
  ) {
    submitted.push({ action: this.action, method: this.method });
  });
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
  await act(async () =>
    root!.render(
      <BrowserAccount hostClient={client} leaving={<p>Signing out…</p>}>
        <Screen />
      </BrowserAccount>,
    ),
  );
  return { client, submitted };
}

const text = () => document.body.textContent ?? "";
function button(label: string) {
  const match = [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!match) throw new Error(`Missing ${label} in ${text()}`);
  return match;
}

it("asks before signing out only this browser, then leaves through the website", async () => {
  const { client, submitted } = await show("https://app.opensteer.test");
  // Signed in, the browser remembers which account, for a sign-in that ends later.
  expect(window.localStorage.getItem("opensteer.account-email")).toBe("alex@example.com");
  await act(async () => button("Sign out…").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Sign out of this browser?");
  expect(dialog.textContent).toContain("Your agents keep running on Mac mini.");
  expect(dialog.textContent).toContain("Your phone and computers stay signed in.");
  // Nothing here deletes anything: Sign out is the plain primary move.
  expect(button("Sign out").className).toContain("btn--primary");
  expect(dialog.querySelector(".btn--destructive")).toBeNull();

  await act(async () => button("Cancel").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(client.getSnapshot().session).toBe("authenticated");

  await act(async () => button("Sign out…").click());
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted[0]).toEqual({
    action: "https://app.opensteer.test/auth/sign-out",
    method: "post",
  });
  expect(client.getSnapshot().session).toBe("authentication-required");
  expect(text()).toContain("Signing out…");
  expect(window.localStorage.getItem("opensteer.signed-out-here")).toBe("1");
  expect(window.localStorage.getItem("opensteer.account-email")).toBeNull();
});

it("says when signing out didn't finish, and stays signed in", async () => {
  const { client, submitted } = await show("https://app.opensteer.test");
  Object.defineProperty(client.rpc, "auth.signOut", {
    configurable: true,
    value: async () => rpcFailure({ code: "unavailable", message: "Unreachable", retryable: true }),
  });
  await act(async () => button("Sign out…").click());
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(text()).toContain("Signing out didn’t finish. Try again."));
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(submitted).toEqual([]);
  expect(client.getSnapshot().session).toBe("authenticated");
});

it("without a website, ends this browser's session and shows the app signed out", async () => {
  const { client, submitted } = await show(null);
  await act(async () => button("Sign out…").click());
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(client.getSnapshot().session).toBe("authentication-required"));
  await vi.waitFor(() => expect(text()).not.toContain("Signing out…"));
  expect(submitted).toEqual([]);
  // Signed out, there is nothing left to sign out of.
  expect(button("Sign out…").disabled).toBe(true);
});

it("at this Opensteer's own address, ends this browser's session and signs in here again", async () => {
  // A Cloud Computer opened at its own address signs in there; the website would only send the
  // browser back with no grant, so signing out never goes through it.
  const { client, submitted } = await show("https://app.opensteer.test", ownAddress);
  await act(async () => button("Sign out…").click());
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(client.getSnapshot().session).toBe("authentication-required"));
  await vi.waitFor(() => expect(text()).not.toContain("Signing out…"));
  expect(submitted).toEqual([]);
  expect(window.localStorage.getItem("opensteer.signed-out-here")).toBe("1");
});

describe("a sign-in in this browser that ended", () => {
  const portalOrigin = "https://app.opensteer.test";
  async function ended(answeringKeys: ReturnType<typeof testHostAuthorityKeys>) {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
      connectAddress,
    );
    const home = {
      canonicalOrigin: window.location.origin,
      deploymentId: createId("deployment"),
      deploymentShape: { kind: "personal" },
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
    } as const;
    vi.stubGlobal("fetch", async () =>
      Response.json(testHostDescriptor(signTestDiscoveryEnvelope(home, answeringKeys))),
    );
    const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.querySelector("#root")!);
    await act(async () =>
      root!.render(<SignInAgain opening={<p>Signing you in…</p>} portalOrigin={portalOrigin} />),
    );
    return replace;
  }
  const signedInAt = (keys: ReturnType<typeof testHostAuthorityKeys>) =>
    window.localStorage.setItem("opensteer.signed-in-at", JSON.stringify(["home", keys.spki]));

  it("comes back by itself where Opensteer switched computers", async () => {
    signedInAt(testHostAuthorityKeys());
    const replace = await ended(testHostAuthorityKeys());
    await vi.waitFor(() =>
      expect(replace).toHaveBeenCalledExactlyOnceWith(`${portalOrigin}/auth/sign-in?silent=1`),
    );
    expect(text()).toBe("Signing you in…");
    expect(window.localStorage.getItem("opensteer.signed-in-at")).toBe("");
  });

  it("is asked for once the person signed out here", async () => {
    signedInAt(testHostAuthorityKeys());
    const { submitted } = await show(portalOrigin);
    await act(async () => button("Sign out…").click());
    await act(async () => button("Sign out").click());
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    act(() => root?.unmount());
    const replace = await ended(testHostAuthorityKeys());
    expect(text()).toContain("Sign in again");
    expect(replace).not.toHaveBeenCalled();
  });
});
