// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import { click, element, mount } from "../workspace/workspace.interaction.test-support.js";

const arrival = vi.hoisted(() => Promise.withResolvers<void>());
vi.mock("./settings-sections.js", async (load) => {
  await arrival.promise;
  return load();
});

// Loading the section and all it brings is not what this test measures.
await vi.importActual("./settings-sections.js");

it("shows Devices immediately and focuses the real heading when the section arrives", async () => {
  await mount("/settings/general");
  await click(element('.settings-navigation__links a[href="/settings/devices"]'));
  expect(element("#settings-title").textContent).toBe("Devices");
  const placeholder = element(".settings-content h1");
  expect(placeholder.textContent).toBe("Devices");
  expect(document.activeElement).not.toBe(placeholder);

  await act(async () => {
    arrival.resolve();
    await vi.dynamicImportSettled();
  });
  // The page itself says when the section has arrived.
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(placeholder.isConnected).toBe(false);
  });
  const heading = element(".settings-content h1");
  expect(heading.textContent).toBe("Devices");
  expect(document.activeElement).toBe(heading);
});
