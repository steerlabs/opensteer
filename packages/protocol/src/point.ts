import { z } from "zod";

export const pointSelectedTextMaxLength = 8_000;

// Only an explicit user selection leaves the native picker: either a cropped
// image or explicitly confirmed highlighted text, never both and never silent
// accessibility fields.
export const PointCropSchema = z
  .strictObject({
    jpeg: z.string().min(4).max(600_000).base64().optional(),
    selectedText: z.string().trim().min(1).max(pointSelectedTextMaxLength).optional(),
    trimmed: z.boolean().optional(),
    label: z.string().trim().min(1).max(160),
    bundleId: z.string().min(1).max(255).optional(),
  })
  .refine(
    (crop) =>
      (crop.jpeg !== undefined && crop.selectedText === undefined && crop.trimmed === undefined) ||
      (crop.selectedText !== undefined && crop.jpeg === undefined),
    { message: "A Point selection must include either an image crop or selected text." },
  );
export type PointCrop = z.infer<typeof PointCropSchema>;
