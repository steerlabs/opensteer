// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SignOutDialog } from "./place-account.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

it.each(["loaded", "failed"] as const)(
  "waits for main's durable sign-out inventory: %s",
  async (outcome) => {
    const read = Promise.withResolvers<readonly { deploymentId: string; name: string }[]>();
    const bridge = { accountSignOutPreview: vi.fn(() => read.promise) };
    const confirm = vi.fn(async () => undefined);
    const close = vi.fn();
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(document.querySelector("#root")!);
    await act(async () =>
      root!.render(<SignOutDialog bridge={bridge} onClose={close} onConfirm={confirm} />),
    );
    const button = () =>
      [...document.querySelectorAll("button")].find((entry) => entry.textContent === "Sign out")!;
    expect(button().disabled).toBe(true);
    expect(document.body.textContent).toContain("Checking");
    expect(document.body.textContent).not.toContain("nothing is deleted");
    await act(async () => {
      if (outcome === "failed") read.reject(new Error("Membership inventory could not be read"));
      else read.resolve([{ deploymentId: "parked-deployment", name: "Studio" }]);
    });
    if (outcome === "failed") {
      expect(button().disabled).toBe(true);
      expect(document.body.textContent).toContain(
        "This Mac’s device memberships could not be read.",
      );
      expect(document.body.textContent).not.toContain("nothing is deleted");
      expect(confirm).not.toHaveBeenCalled();
    } else {
      expect(button().disabled).toBe(false);
      expect(document.body.textContent).toContain(
        "This Mac is removed from Studio, and browser profiles kept on this Mac for it are deleted.",
      );
      // A device Mac runs no Opensteer, so nothing stops for anyone else.
      expect(document.body.textContent).not.toContain("until someone signs in again");
      await act(async () => button().click());
      expect(confirm).toHaveBeenCalledOnce();
    }
  },
);

it("says, on the Mac that runs Opensteer, that signing out stops it for everyone until someone signs in", async () => {
  const bridge = { accountSignOutPreview: vi.fn(async () => []) };
  const confirm = vi.fn(async () => undefined);
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.querySelector("#root")!);
  const snapshot = {
    account: { available: true, email: "ada@example.test", status: "signed-in" },
    mainComputer: {
      accountKnown: true,
      elsewhere: null,
      here: "main",
      hereName: "Studio Mac",
      online: true,
      ownerEmail: "ada@example.test",
    },
  } as never;
  await act(async () =>
    root!.render(
      <SignOutDialog bridge={bridge} onClose={vi.fn()} onConfirm={confirm} snapshot={snapshot} />,
    ),
  );
  await act(async () => undefined);
  expect(document.body.textContent).toContain("Sign out of ada@example.test?");
  expect(document.body.textContent).toContain(
    "Opensteer stops on this Mac, so agents, automations and your other devices stop until someone signs in again; nothing is deleted.",
  );
  const button = [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent === "Sign out",
  )!;
  expect(button.className).toContain("btn--danger");
  await act(async () => button.click());
  expect(confirm).toHaveBeenCalledOnce();
});
