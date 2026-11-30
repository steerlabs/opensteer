import { describe, expect, it } from "vitest";
import {
  attachmentBadge,
  attachmentDetail,
  attachmentKind,
  formatAttachmentSize,
  isInlineImageType,
} from "./attachment-detail.js";

/*
 * How a file is named on its piece, in every client. What can go wrong: a long
 * vendor media type is printed as the kind; an unknown size reads "0 B" or a
 * dash; an SVG is drawn as a picture.
 */
describe("attachment detail", () => {
  it("names the kind from the file's name before its media type", () => {
    expect(attachmentKind("Q4 roadmap.pdf", "application/octet-stream")).toBe("PDF");
    expect(attachmentKind("photo", "image/png")).toBe("PNG");
    expect(attachmentKind("notes", "text/markdown; charset=utf-8")).toBe("MARKDOWN");
    expect(attachmentKind("data", "application/octet-stream")).toBe("FILE");
    expect(
      attachmentKind(
        "report",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ),
    ).toBe("FILE");
    expect(attachmentKind("image", "image/svg+xml")).toBe("SVG");
  });

  it("prints at most four letters on a badge", () => {
    expect(attachmentBadge("budget.xlsx", "application/vnd.ms-excel")).toBe("XLSX");
    expect(attachmentBadge("notes.markdown", "text/markdown")).toBe("MARK");
    expect(attachmentBadge("blob", "")).toBe("FILE");
  });

  it("sizes files as people read them, and leaves out sizes not known", () => {
    expect(formatAttachmentSize(812)).toBe("812 B");
    expect(formatAttachmentSize(4_300)).toBe("4.2 KB");
    expect(formatAttachmentSize(38_912)).toBe("38 KB");
    expect(formatAttachmentSize(1_258_291)).toBe("1.2 MB");
    expect(formatAttachmentSize(0)).toBeNull();
    expect(formatAttachmentSize(undefined)).toBeNull();
    expect(formatAttachmentSize(Number.NaN)).toBeNull();
  });

  it("joins kind and size", () => {
    expect(attachmentDetail("a.png", "image/png", 1_258_291)).toBe("PNG · 1.2 MB");
    expect(attachmentDetail("a.png", "image/png")).toBe("PNG");
    expect(attachmentDetail("a.png", "image/png", 0)).toBe("PNG");
  });

  it("draws only natively read rasters as pictures", () => {
    expect(isInlineImageType("image/PNG")).toBe(true);
    expect(isInlineImageType("image/jpeg")).toBe(true);
    expect(isInlineImageType("image/webp")).toBe(true);
    expect(isInlineImageType("image/svg+xml")).toBe(false);
    expect(isInlineImageType("image/heic")).toBe(false);
  });
});
