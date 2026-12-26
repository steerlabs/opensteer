// @vitest-environment happy-dom
import {
  signTestDiscoveryEnvelope,
  testHostAuthorityKeys,
  testHostDescriptor,
} from "@opensteer/client/test-support";
import { createId } from "@opensteer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserHostAccess } from "../host/browser-host-access.js";
import {
  forgetSignedInAt,
  leaveToSignIn,
  rememberSignedInAt,
  returnToPlace,
  signedOutBySwitch,
} from "./signed-in-at.js";

const home = {
  canonicalOrigin: window.location.origin,
  deploymentId: createId("deployment"),
  deploymentShape: { kind: "personal" },
  hostInstanceId: createId("hostInstance"),
  hostKey: { algorithm: "Ed25519" },
} as const;
let keys = testHostAuthorityKeys();
let answers = true;

beforeEach(() => {
  answers = true;
  vi.stubGlobal("fetch", async () =>
    answers
      ? Response.json(testHostDescriptor(signTestDiscoveryEnvelope(home, keys)))
      : new Response(null, { status: 503 }),
  );
});
afterEach(() => {
  forgetSignedInAt();
  vi.unstubAllGlobals();
});

const signIn = async () =>
  rememberSignedInAt((await browserHostAccess(window.location.origin)).authorityKey!);
const switchComputers = () => void (keys = testHostAuthorityKeys());
/** Another tab: it shares only what the browser keeps. */
const anotherTab = async () => {
  vi.resetModules();
  return import("./signed-in-at.js");
};

it("knows a switch from the computer's own key, once", async () => {
  await signIn();
  switchComputers();
  // However often the page asks, it is one answer: React may render a screen twice.
  const first = signedOutBySwitch();
  expect(signedOutBySwitch()).toBe(first);
  expect(await first).toBe(true);
  expect((await anotherTab()).signedOutBySwitch()).toBeNull();
});

it("knows it in a page opened after the switch, and not again in the next", async () => {
  await signIn();
  switchComputers();
  expect(await (await anotherTab()).signedOutBySwitch()).toBe(true);
  expect((await anotherTab()).signedOutBySwitch()).toBeNull();
});

it("knows it in every tab that was open during the switch", async () => {
  const other = await anotherTab();
  await signIn();
  other.rememberSignedInAt(window.localStorage.getItem("opensteer.signed-in-at")!);
  switchComputers();
  expect(await signedOutBySwitch()).toBe(true);
  expect(await other.signedOutBySwitch()).toBe(true);
});

it("stays signed out in every tab once the person signed out in one", async () => {
  const other = await anotherTab();
  await signIn();
  other.rememberSignedInAt(window.localStorage.getItem("opensteer.signed-in-at")!);
  other.forgetSignedInAt();
  switchComputers();
  expect(signedOutBySwitch()).toBeNull();
});

it("takes a sign-in that ended at the same computer for what it is, also after a later switch", async () => {
  await signIn();
  expect(await signedOutBySwitch()).toBe(false);
  switchComputers();
  expect((await anotherTab()).signedOutBySwitch()).toBeNull();
});

it("leaves whoever signed out here, or was never signed in, signed out", async () => {
  expect(signedOutBySwitch()).toBeNull();
  await signIn();
  forgetSignedInAt();
  switchComputers();
  expect(signedOutBySwitch()).toBeNull();
});

it("brings the tab back to where it was, once", () => {
  const replace = vi.spyOn(window.location, "replace").mockImplementation(() => {});
  window.history.replaceState(null, "", "/tasks/thr_1?view=files#top");
  leaveToSignIn("https://app.opensteer.test/auth/sign-in?silent=1");
  expect(replace).toHaveBeenCalledExactlyOnceWith(
    "https://app.opensteer.test/auth/sign-in?silent=1",
  );
  window.history.replaceState(null, "", "/");
  returnToPlace();
  const at = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
  expect(at()).toBe("/tasks/thr_1?view=files#top");
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe("/");
  // Whoever opened another page meanwhile stays on it.
  leaveToSignIn("https://app.opensteer.test/auth/sign-in?silent=1");
  window.history.replaceState(null, "", "/settings/devices");
  returnToPlace();
  expect(at()).toBe("/settings/devices");
  window.history.replaceState(null, "", "/");
});

it("asks the person where the computer can't prove its key", async () => {
  await signIn();
  switchComputers();
  answers = false;
  expect(await signedOutBySwitch()).toBe(false);
});
