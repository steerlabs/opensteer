// @vitest-environment happy-dom
import type { MockHostClient } from "@opensteer/client/mock";
import { act } from "react";
import { expect, it } from "vitest";
import { client, mount, until } from "../workspace/workspace.interaction.test-support.js";

/*
 * What can go wrong: the Home says its main computer is moving, how far it got, or that a Cloud
 * Computer is ready, with nothing else in its state changing, and Home goes on showing the last.
 */
const source = () => client as MockHostClient;
const notices = () =>
  [...document.querySelectorAll<HTMLElement>('[data-about="computer"]')]
    .map((notice) => notice.textContent ?? "")
    .join("\n");

it("follows a move of the main computer while Home stays open", async () => {
  await mount("/");
  expect(notices()).toBe("");
  await act(async () => source().mockMainComputer("moving"));
  await until("The move was never said", () => expect(notices()).toContain("Moving to"));
  const started = notices();
  await act(async () => source().mockMainComputer("moving-packing"));
  await until("The move's progress was never said", () => {
    expect(notices()).toContain("40%");
    expect(notices()).not.toBe(started);
  });
  await act(async () => source().mockMainComputer("ok"));
  await until("The move outlived its end", () => expect(notices()).toBe(""));
});

it("takes away the ready Cloud Computer once the person puts it off", async () => {
  await mount("/");
  await act(async () => source().mockMainComputer("cloud-ready"));
  await until("The Cloud Computer was never offered", () => expect(notices()).not.toBe(""));
  await act(async () => source().mockMainComputer("cloud-put-off"));
  await until("The offer outlived its answer", () => expect(notices()).toBe(""));
});
