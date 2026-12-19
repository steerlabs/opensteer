import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { formatReferenceLink, refused } from "@opensteer/core";
import type { CommandService } from "@opensteer/orchestration";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import { operationId, requireRun, runAdmission } from "../mcp/operations.js";
import type { AgentToolHandlers, ToolCall } from "../mcp/handlers/types.js";
import type { TranscriptFileAccess } from "../threads/transcript-file-access.js";
import { htmlRenderFileName } from "./layout.js";
import { prepareVisual } from "./document.js";
import { previewVisual } from "./preview.js";

export function visualTools(
  access: TranscriptFileAccess,
  commands: Pick<CommandService, "publishPersonMessage">,
): Pick<AgentToolHandlers, "html_preview" | "html_render"> {
  const prepare = async (call: ToolCall<"html_preview"> | ToolCall<"html_render">) => {
    const caller = requireRun(call.caller);
    if (caller.agentConnection)
      throw refused("forbidden", "Visuals are available in personal tasks.");
    const context = { threadId: caller.claims.threadId, userId: caller.userId };
    return prepareVisual(call.input, async (path, maxBytes) => {
      const source = await access.normalizeImageSource({
        kind: "path",
        path,
        runId: caller.claims.runId,
      });
      const file = await access.resolve(source, context, call.signal);
      if (!file || file.sizeBytes > maxBytes)
        throw refused("bad_request", "Visual file unavailable or too large: " + path);
      return access.read(file.resource, context, { full: true, maxBytes }, call.signal);
    });
  };
  return {
    html_preview: async (call) =>
      previewVisual(await prepare(call), call.input.width, call.input.theme, call.signal),
    html_render: async (call) => {
      const caller = requireRun(call.caller);
      const html = await prepare(call);
      const requestId = operationId(caller, call.operationKey, "html_render");
      const bytes = Buffer.from(html);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const attachments = access.options.attachments;
      const attachment = await attachments.reserve({
        uploaderId: caller.userId,
        name: htmlRenderFileName(call.input.title),
        mediaType: visualMediaType,
        sizeBytes: bytes.length,
        idempotencyKey: "visual:" + requestId + ":" + sha256,
      });
      if (attachment.state !== "ready")
        await attachments.upload({
          attachmentId: attachment.id,
          userId: caller.userId,
          expectedSha256: sha256,
          body: Readable.from([bytes]),
          ...(call.signal ? { signal: call.signal } : {}),
        });
      await call.checkLive?.();
      const { message } = await commands.publishPersonMessage({
        admission: runAdmission(caller, "html_render", call.input, requestId),
        message: call.input.title,
        visual: { id: attachment.id, sha256 },
      });
      return { messageId: message.id, link: formatReferenceLink(message.id, call.input.title) };
    },
  };
}
