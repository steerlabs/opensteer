import type { z } from "zod";
import {
  type ArtifactContentPart,
  type Attachment,
  type ContentPart,
  type ContentPartSchema,
} from "@opensteer/core";

export function artifactPart(attachment: Attachment): ArtifactContentPart {
  return {
    artifactId: attachment.id,
    mediaType: attachment.mediaType,
    name: attachment.name,
    sizeBytes: attachment.sizeBytes,
    type: "artifact",
  };
}

/** A part as a command carries it, before the Host has read its identifiers. */
export type SentContentPart = ContentPart | z.input<typeof ContentPartSchema>;

export function artifactParts(content: readonly SentContentPart[]): ArtifactContentPart[] {
  return content.flatMap((part) => (part.type === "artifact" ? [part] : []));
}

/** The words a person wrote, without the attachments that travel beside them. */
export function messageText(content: readonly SentContentPart[]): string {
  return content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}
