import { ThreadIdSchema, type ThreadId, type TabOpenedBy } from "@opensteer/core";
import {
  appIdFromHostname,
  appOriginTicketParameter,
  isAppOriginUrl,
} from "@opensteer/shared/appFrame";
import type { HostClient, HostSnapshot } from "./client.js";
import { unwrapRpcResult } from "./rpc-result.js";

export interface TaskPreviewLink {
  readonly threadId: ThreadId;
  readonly port: number;
  readonly path: string;
  readonly hash: string;
}

// Do not let URL repair change an ordinary link into a request on the task computer.
function address(raw: string) {
  if (
    !/^(?:http:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):[1-9]\d{3,4}(?:[/?#]|$)/iu.test(raw) ||
    /[\\\s\p{Cc}]/u.test(raw) ||
    /\/\.{1,2}(?:\/|$)/u.test(raw)
  )
    return null;
  try {
    const url = new URL(/^http:/iu.test(raw) ? raw : "http://" + raw);
    const port = Number(url.port);
    const path = url.pathname + url.search;
    return port >= 1024 &&
      port !== 5432 &&
      path.length <= 1024 &&
      !path.startsWith("//") &&
      !url.searchParams.has(appOriginTicketParameter)
      ? { port, path, hash: url.hash }
      : null;
  } catch {
    return null;
  }
}

/** A task can open the tab itself, or its person can follow a link from the conversation. */
export function taskForPreview(opened: TabOpenedBy | undefined, fromConversation?: string | null) {
  return opened && typeof opened === "object" && "taskId" in opened
    ? opened.taskId
    : (fromConversation ?? null);
}

export function taskPreviewLink(
  task: string | null | undefined,
  url: string,
): TaskPreviewLink | null {
  if (!task) return null;
  const link = address(url.trim());
  if (!link) return null;
  const id = ThreadIdSchema.safeParse(task);
  return id.success ? { threadId: id.data, ...link } : null;
}

/**
 * The same link where the Home can show it now. Anywhere else, as on a Home that doesn't offer it
 * or is out of reach, the address opens like any other.
 */
export function offeredPreviewLink(
  snapshot: Pick<HostSnapshot, "connection" | "taskPreviewAvailable">,
  task: string | null | undefined,
  url: string,
): TaskPreviewLink | null {
  return snapshot.taskPreviewAvailable === true && snapshot.connection !== "offline"
    ? taskPreviewLink(task, url)
    : null;
}

/** Console output is still copied verbatim. Offer each local link once beside it. */
export function previewLinks(output: string): string[] {
  const found = new Set<string>();
  // Vite colors the port separately. Strip only terminal styling, and only for matching.
  // oxlint-disable-next-line no-control-regex -- ANSI styling begins with ESC.
  const text = output.replace(/\u001b\[[0-9;]*m/gu, "");
  for (const match of text.matchAll(
    /(?:^|[\s('"<>])((?:http:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d{4,5}(?:[/?#][^\s<>"')\p{Cc}]*)?)(?=$|[\s)'"<>\p{Cc}])/giu,
  )) {
    if (address(match[1]!)) found.add(match[1]!);
    if (found.size === 8) break;
  }
  return [...found];
}

export async function openTaskPreview(
  rpc: Pick<HostClient["rpc"], "task.preview">,
  target: TaskPreviewLink,
) {
  const { hash, ...address } = target;
  const view = unwrapRpcResult(await rpc["task.preview"]({ ...address, theme: "dark" }));
  if ("waiting" in view) return null;
  if (!("id" in view)) throw new Error("Preview unavailable");
  const close = () => {
    void rpc["task.preview"]({ close: view.id }).catch(() => undefined);
  };
  if (
    !isAppOriginUrl(view.entryUrl) ||
    appIdFromHostname(new URL(view.entryUrl).hostname) !== view.id
  ) {
    close();
    throw new Error("Preview unavailable");
  }
  return { url: view.entryUrl + hash, close };
}
