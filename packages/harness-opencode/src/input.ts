import { attachmentNativeImageMediaTypes, OpensteerError } from "@opensteer/core";
import {
  harnessTurnPreamble,
  slashInput,
  nativeImageBase64Budget,
  nativeImageNeedsPreparation,
  prepareNativeImage,
  resolvedInputParts,
  resolvedInputSequence,
  type HarnessInput,
  type HarnessRunInput,
  type ResolvedAttachment,
} from "@opensteer/harness";
import { pathToFileURL } from "node:url";
import type { Prompt } from "./api.js";

const opencodeNativeImageLimits = {
  maxEdge: 2_000,
  mediaTypes: attachmentNativeImageMediaTypes,
} as const;
const opencodeImageMaxBase64 = 5 * 1_024 * 1_024;
const opencodeDeliveryImageMaxBase64 = 24 * 1_024 * 1_024;

export async function opencodePromptInput(
  inputs: readonly HarnessInput[],
  turn: Pick<HarnessRunInput, "context" | "reports"> | undefined,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
): Promise<Pick<Prompt, "text" | "files">> {
  if (inputs.length === 0) {
    throw new OpensteerError({
      code: "bad_request",
      message: "OpenCode turn inputs cannot be empty",
    });
  }
  const reportPrompt =
    turn && harnessTurnPreamble(turn, (input) => opencodeInputBody(input, attachments));
  const limits = {
    ...opencodeNativeImageLimits,
    maxBytes: nativeImageBase64Budget({
      count: inputs.reduce(
        (count, input) => count + resolvedInputParts(input, attachments).images.length,
        0,
      ),
      perImage: opencodeImageMaxBase64,
      total: opencodeDeliveryImageMaxBase64,
    }),
  };
  const text = reportPrompt ? [reportPrompt] : [];
  const files: { uri: string; name: string }[] = [];
  for (const input of inputs) {
    for (const part of resolvedInputSequence(input, attachments)) {
      if (part.type === "text") {
        text.push(part.text);
        continue;
      }
      const { attachment, path } = part.attachment;
      if (!(await nativeImageNeedsPreparation(part.attachment, limits))) {
        files.push({
          name: attachment.name,
          uri: pathToFileURL(path).href,
        });
        continue;
      }
      const prepared = await prepareNativeImage(part.attachment, limits);
      files.push({
        name: attachment.name,
        uri: `data:${prepared.mediaType};base64,${prepared.bytes.toString("base64")}`,
      });
    }
  }
  if (reportPrompt && slashInput(inputs[0])) text.push(text.shift()!);
  return { text: text.join("\n\n"), ...(files.length ? { files } : {}) };
}

function opencodeInputBody(
  input: HarnessInput,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
): string {
  const projected = resolvedInputParts(input, attachments);
  if (projected.images.length > 0)
    throw new OpensteerError({
      code: "bad_request",
      message: "OpenCode report context cannot contain image input",
    });
  return projected.body;
}
