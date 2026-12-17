// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { opensteerDesktopClient, opensteerMobileClient } from "@opensteer/core";
import { NativeOAuthConsent } from "./native-oauth-consent.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** Answers the question, with the Home sending the browser to `url`. */
async function answer(choice: "Allow" | "Deny", url: string) {
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
  const complete = vi.fn(async () => ({ ok: true as const, data: { url } }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <NativeOAuthConsent
        oauthQuery="signed"
        rpc={{ "auth.native.complete": complete } as never}
      />,
    ),
  );
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === choice,
  );
  await act(async () => button!.click());
  expect(complete).toHaveBeenCalledWith({ accept: choice === "Allow", oauthQuery: "signed" });
  expect(assign).toHaveBeenCalledExactlyOnceWith(url);
  return container;
}

it("says the sign-in is done once the desktop app has it, and can open the app again", async () => {
  const url = `${opensteerDesktopClient.hostCallback}?code=c&state=s`;
  const page = await answer("Allow", url);
  expect(page.querySelector("h1")?.textContent).toBe("You’re signed in");
  expect(page.querySelector("button")).toBeNull();
  const open = page.querySelector("a");
  expect(open?.textContent).toBe("Open desktop app");
  expect(open?.getAttribute("href")).toBe(url);
});

it("says the sign-in was declined once the desktop app was told so", async () => {
  const page = await answer(
    "Deny",
    `${opensteerDesktopClient.hostCallback}?error=access_denied&state=s`,
  );
  expect(page.querySelector("h1")?.textContent).toBe("Sign-in was declined");
});

it("leaves a phone's sheet as it was, which closes by itself", async () => {
  const page = await answer("Allow", `${opensteerMobileClient.hostCallback}?code=c&state=s`);
  expect(page.querySelector("h1")?.textContent).toBe("Sign in to Opensteer");
  expect(page.querySelector("button")?.disabled).toBe(true);
});
