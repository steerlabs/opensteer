// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MockHostClient } from "@opensteer/client/mock";
import { rpcFailure } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { returnToPlace } from "../account/sign-in-stands.js";
import { BrowserAccount, SignInAgain } from "./browser-account.js";
import { composerDraftKey, composerDrafts } from "./composer-drafts.js";
import { useSignOutRequest } from "./places/place-account.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
  window.localStorage.clear();
  window.sessionStorage.clear();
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
  const key = composerDraftKey(
    { deploymentId: "studio", userId: "alex" },
    { kind: "thread", threadId: "second" },
  );
  await composerDrafts.update(key, { text: "Unsent" });
  // Signed in, the browser remembers which account, for a sign-in that ends later.
  expect(window.localStorage.getItem("opensteer.account-email")).toBe("alex@example.com");
  await act(async () => button("Sign out…").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Sign out of this browser?");
  expect(dialog.textContent).toContain("Your agents keep running on Mac mini.");
  expect(dialog.textContent).toContain("Your phone and computers stay signed in.");
  const question = dialog.textContent;
  expect(button("Sign out").className).toContain("btn--primary");
  expect(dialog.querySelector(".btn--destructive")).toBeNull();

  await act(async () => button("Cancel").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(client.getSnapshot().session).toBe("authenticated");
  expect(composerDrafts.read(key)?.text).toBe("Unsent");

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
  expect(composerDrafts.read(key)).toBeNull();
  expect(question).toContain("You may lose unsent drafts and their attachments in this browser.");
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
  window.history.replaceState({ idx: 3 }, "", "/?group=1#job=My%20notes");
  const length = window.history.length;
  await act(async () => button("Sign out…").click());
  await act(async () => button("Sign out").click());
  await vi.waitFor(() => expect(client.getSnapshot().session).toBe("authentication-required"));
  await vi.waitFor(() => expect(text()).not.toContain("Signing out…"));
  expect(submitted).toEqual([]);
  expect(window.location.href).toBe(ownAddress + "?group=1");
  expect(window.history.length).toBe(length);
  expect(window.history.state).toEqual({ idx: 3 });
  expect(window.localStorage.getItem("opensteer.signed-out-here")).toBe("1");
});

describe("a sign-in in this browser that ended", () => {
  const portalOrigin = "https://app.opensteer.test";
  /** The app after its session ended, at a computer that answers so for the sign-in it holds. */
  async function ended(answer: Promise<Response>) {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(
      connectAddress,
    );
    vi.stubGlobal("fetch", () => answer);
    const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.querySelector("#root")!);
    await act(async () =>
      root!.render(
        <SignInAgain
          leaving={<p>Signing you in…</p>}
          opening={<p>Getting Opensteer ready…</p>}
          portalOrigin={portalOrigin}
        />,
      ),
    );
    return replace;
  }

  it("comes back by itself where nobody ended it, as after a switch", async () => {
    const replace = await ended(Promise.resolve(Response.json({ stands: true })));
    await vi.waitFor(() =>
      expect(replace).toHaveBeenCalledExactlyOnceWith(`${portalOrigin}/auth/sign-in?silent=1`),
    );
    expect(text()).toBe("Signing you in…");
  });

  it("says that Opensteer moved once more right after that, and goes on with one press", async () => {
    window.sessionStorage.setItem("opensteer.left-to-sign-in", JSON.stringify([Date.now(), ""]));
    const replace = await ended(Promise.resolve(Response.json({ stands: true })));
    await vi.waitFor(() => expect(text()).toContain("Opensteer moved to another computer"));
    expect(text()).not.toContain("ended");
    const choices = document.querySelectorAll(".setup-frame__column button");
    expect([...choices].map((choice) => choice.textContent)).toEqual([
      "Continue",
      "Sign in another way",
    ]);
    expect(replace).not.toHaveBeenCalled();
    await act(async () => button("Continue").click());
    expect(replace).toHaveBeenCalledExactlyOnceWith(`${portalOrigin}/auth/sign-in?silent=1`);
    expect(text()).toBe("Signing you in…");
  });

  it("offers the other ways to sign in there, and still doesn't say that it ended", async () => {
    window.sessionStorage.setItem("opensteer.left-to-sign-in", JSON.stringify([Date.now(), ""]));
    await ended(Promise.resolve(Response.json({ stands: true })));
    await vi.waitFor(() => expect(text()).toContain("Opensteer moved to another computer"));
    await act(async () => button("Sign in another way").click());
    expect(text()).toContain("Sign in again");
    expect(text()).toContain("Continue with Google");
    expect(text()).not.toContain("ended");
  });

  it("closes a first task before asking for the person again", async () => {
    let answer!: (response: Response) => void;
    await ended(new Promise((resolve) => (answer = resolve)));
    window.history.replaceState(null, "", "/?group=4#job=Notes");
    await act(async () => answer(Response.json({ stands: false })));
    await vi.waitFor(() => expect(text()).toContain("Continue with Google"));
    expect(window.location.href).toBe(connectAddress + "?group=4");
  });

  it("is asked for where it ran out or somebody ended it", async () => {
    window.localStorage.setItem("opensteer.account-email", "alex@example.test");
    let answer!: (response: Response) => void;
    const replace = await ended(new Promise((resolve) => (answer = resolve)));
    // Nothing is said of signing in before it is known.
    expect(text()).toBe("Getting Opensteer ready…");
    await act(async () => answer(Response.json({ stands: false })));
    await vi.waitFor(() => expect(text()).toContain("Sign in again"));
    expect(replace).not.toHaveBeenCalled();
  });

  it("returns from a chosen provider to the page this tab left", async () => {
    const replace = await ended(Promise.resolve(Response.json({ stands: false })));
    window.history.replaceState(null, "", "/settings/devices?tab=mine#phone");
    await act(async () => button("Continue with Google").click());
    expect(replace).toHaveBeenCalledExactlyOnceWith(`${portalOrigin}/auth/sign-in?provider=google`);
    window.history.replaceState(null, "", "/");
    returnToPlace();
    expect(window.location.href).toBe(`${connectAddress}settings/devices?tab=mine#phone`);
  });
});
