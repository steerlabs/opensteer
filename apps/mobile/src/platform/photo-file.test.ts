import { expect, it, vi } from "vitest";

vi.mock("expo-image-manipulator", () => ({ ImageManipulator: {}, SaveFormat: { JPEG: "jpeg" } }));
vi.mock("react-native", () => ({ Dimensions: {}, Platform: { OS: "android" } }));
const { centredCrop } = await import("./photo-file.js");

it("keeps the middle of the photo, in the preview's shape", () => {
  // A tall panel over a wider sensor loses its sides; a wide one, its top and foot.
  expect(centredCrop({ height: 4000, width: 3000 }, 0.5)).toEqual({
    height: 4000,
    originX: 500,
    originY: 0,
    width: 2000,
  });
  expect(centredCrop({ height: 4000, width: 3000 }, 1.5)).toEqual({
    height: 2000,
    originX: 0,
    originY: 1000,
    width: 3000,
  });
});
