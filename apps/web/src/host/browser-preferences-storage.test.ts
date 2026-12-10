// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { BrowserPreferences } from "@opensteer/client/host";
import { browserPreferencesStorage } from "./browser-host-client.js";

afterEach(() => localStorage.clear());

it("hears the pins another window of the app writes", () => {
  const preferences = new BrowserPreferences(browserPreferencesStorage);
  preferences.setScope({ deploymentId: "dep", userId: "ada" });
  let heard = 0;
  const stop = preferences.subscribe(() => heard++);
  expect(preferences.pinnedItems).toEqual([]);

  // Another window pins: the browser writes its storage and tells every other window.
  const key = "opensteer.pinned.v1:dep:ada:0";
  localStorage.setItem(key, "plugin:trip");
  window.dispatchEvent(
    new StorageEvent("storage", { key, newValue: "plugin:trip", storageArea: localStorage }),
  );
  expect(heard).toBe(1);
  expect(preferences.pinnedItems).toEqual(["plugin:trip"]);

  // Another key of the app's is not about pins.
  window.dispatchEvent(
    new StorageEvent("storage", { key: "opensteer.sidebar-width", storageArea: localStorage }),
  );
  expect(heard).toBe(1);
  stop();
  window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
  expect(heard).toBe(1);
});
