import { z } from "zod";

// Only a crop leaves the native picker. There is deliberately no request for a
// display, coordinates, accessibility values, or a silent screenshot.
export const PointCropSchema = z.strictObject({
  jpeg: z.string().min(4).max(600_000).base64(),
  label: z.string().trim().min(1).max(160),
  bundleId: z.string().min(1).max(255).optional(),
});
