import { expect, it } from "vitest";
import { dataAppName } from "./access-requests.js";

it("recognizes old data-app names without confusing the device with its plugin", () => {
  expect(dataAppName({ id: "apple-calendar" })).toBe("calendar");
  expect(dataAppName({ id: "iphone-calendar" })).toBe("calendar");
  expect(dataAppName({ id: "android-phone" })).toBe("android-phone");
});
