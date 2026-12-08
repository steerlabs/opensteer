import { expect, it } from "vitest";
import { layoutPageTarget } from "./layout-navigation.js";

/*
 * Where a page opened from the phone layout may go. What can go wrong:
 * - a plugin's page opens the interface's screens, with a row or query of its choosing;
 * - a page opens anything at a page id before the phone knows which id is the screens';
 * - a screen can't open another screen, or a plugin's page at a path.
 */

const screens = "app_11111111-1111-4111-8111-111111111111";
const plugin = "app_22222222-2222-4222-8222-222222222222";
const other = "app_33333333-3333-4333-8333-333333333333";

it("lets a screen open another screen and a plugin's page at a path", () => {
  const onScreen = { pluginId: screens, screens };
  expect(layoutPageTarget({ screen: "/thread?row=t-2" }, onScreen)).toEqual({
    pluginId: screens,
    path: "/thread?row=t-2",
  });
  expect(layoutPageTarget({ appId: plugin, path: "/threads/1" }, onScreen)).toEqual({
    pluginId: plugin,
    path: "/threads/1",
  });
  expect(layoutPageTarget({ appId: screens, path: "/inbox" }, onScreen)).toEqual({
    pluginId: screens,
    path: "/inbox",
  });
});

it("refuses a plugin's page that opens the interface's screens, by name or by page id", () => {
  const onPage = { pluginId: plugin, screens };
  expect(layoutPageTarget({ screen: "/thread?row=chosen" }, onPage)).toBeNull();
  expect(layoutPageTarget({ appId: screens, path: "/thread?row=chosen" }, onPage)).toBeNull();
  // Another plugin's page at a path is fine.
  expect(layoutPageTarget({ appId: other, path: "/x" }, onPage)).toEqual({
    pluginId: other,
    path: "/x",
  });
});

it("opens nothing at a page id before the phone has read its interface", () => {
  const unread = { pluginId: plugin, screens: undefined };
  expect(layoutPageTarget({ appId: other, path: "/x" }, unread)).toBeNull();
  expect(layoutPageTarget({ screen: "/thread" }, unread)).toBeNull();
  // Without a path, and what isn't a page, is any app's handling.
  expect(layoutPageTarget({ appId: other }, unread)).toBe("standard");
  expect(layoutPageTarget({ taskId: "thr_1" } as never, unread)).toBe("standard");
});
