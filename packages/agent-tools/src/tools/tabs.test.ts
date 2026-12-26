import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { guestPageHint, tab_close, tab_open, tabOpenTarget } from "./tabs.js";

const url = "https://example.com";
const profileId = createId("browserProfile");
const computerId = createId("device");
const windowId = `win_${crypto.randomUUID()}`;
const pluginId = `app_${crypto.randomUUID()}`;
const opened = (input: object) => tabOpenTarget(tab_open.input.parse(input));
const refusal = (input: object) =>
  tab_open.input.safeParse(input).error?.issues.map(({ message }) => message);

it("knows what to open by the field that names it", () => {
  const viewport = { width: 800, height: 600 };
  expect(opened({ url, profileId })).toEqual({ kind: "page", url, profileId });
  expect(opened({ url, viewport, operationKey: "one" })).toEqual({
    kind: "page",
    url,
    guest: true,
    viewport,
  });
  expect(opened({ url, computerId })).toMatchObject({ guest: true, computerId });
  expect(opened({ windowId, computerId })).toEqual({ kind: "window", windowId, computerId });
  expect(opened({ bundleId: "com.example.app", computerId })).toMatchObject({ kind: "window" });
  expect(opened({ pluginId })).toEqual({ kind: "plugin", pluginId });
  expect(opened({ computerId })).toEqual({ kind: "phone", computerId });
});

it("speaks of sign-ins only where nobody chose them", () => {
  const said = (input: object) => guestPageHint(tab_open.input.parse(input));
  expect(said({ url })).toContain("sign-ins");
  for (const input of [
    { url, profileId },
    { pluginId },
    { target: { kind: "page", url, guest: true } },
  ])
    expect(said(input)).toBeUndefined();
});

it("says in one sentence what is missing or too much", () => {
  expect(refusal({ url, profileId, computerId })).toEqual([
    expect.stringContaining("Leave out computerId"),
  ]);
  for (const input of [
    {},
    { profileId },
    { url, pluginId },
    { windowId, bundleId: "a", computerId },
  ])
    expect(refusal(input)).toEqual([expect.stringContaining("Give one thing to open")]);
  expect(refusal({ windowId })).toEqual([expect.stringContaining("computerId")]);
  expect(refusal({ pluginId, profileId })).toEqual([expect.stringContaining("need a url")]);
  expect(refusal({ kind: "page", url })).toHaveLength(1);
});

it("still takes what was written up to 0.1.219, and shows only the new form", () => {
  const page = { kind: "page", url, guest: true };
  expect(opened({ target: page })).toEqual(page);
  expect(opened({ target: { kind: "phone", computerId } })).toEqual({ kind: "phone", computerId });
  for (const input of [{ target: { url } }, { target: page, url }, { target: page, profileId }])
    expect(refusal(input)).toEqual([expect.stringContaining("Leave out target")]);
  const { success } = tab_close.input.safeParse({ tabIds: ["one", "two"] });
  expect(success).toBe(true);
  expect(tab_close.input.safeParse({ tabId: "one" }).success).toBe(true);
  for (const input of [{}, { tabId: "one", tabIds: ["two"] }])
    expect(tab_close.input.safeParse(input).error?.issues).toMatchObject([
      { message: "Give the tabId of one tab." },
    ]);
  const shown = JSON.stringify([tab_open, tab_close].map((tool) => tool.advertisedInputSchema));
  expect(shown).not.toMatch(/target|tabIds/u);
});
