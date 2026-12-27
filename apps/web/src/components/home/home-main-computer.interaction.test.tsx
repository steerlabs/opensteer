// @vitest-environment happy-dom
import type { MockHostClient } from "@opensteer/client/mock";
import { act } from "react";
import { expect, it } from "vitest";
import { client, mount, until } from "../workspace/workspace.interaction.test-support.js";

/*
 * What can go wrong: the Home says that agents rest for a switch, or that they go on, with nothing
 * else in its state changing, and Home goes on showing the last. Or it speaks of a switch while
 * everything still works.
 */
const source = () => client as MockHostClient;
const notices = () =>
  [...document.querySelectorAll<HTMLElement>('[data-about="computer"]')]
    .map((notice) => notice.textContent ?? "")
    .join("\n");

it("says that agents rest for a switch, for as long as they do, while Home stays open", async () => {
  await mount("/");
  await act(async () => source().mockMainComputer("moving-packing"));
  await until("The pause was never said", () => expect(notices()).toContain("Switching to"));
  await act(async () => source().mockMainComputer("ok"));
  await until("The pause outlived its end", () => expect(notices()).toBe(""));
});

it("leaves a Cloud Computer that is ready, and files on their way, to Devices", async () => {
  await mount("/");
  for (const scene of ["cloud-copying", "cloud-ready", "moving", "moving-copying"] as const) {
    await act(async () => source().mockMainComputer(scene));
    expect(notices()).toBe("");
  }
});
