import { noBrowserSessionId, type ContentPart } from "@opensteer/core";

/**
 * A message for a Home from before `page-by-tab-v1`, which knows a page only by its session: one
 * named by its tab alone is written out, after the rest, as the title and address it stands for.
 * Goes once no Home this app still speaks to is without that capability.
 */
export function writePagesOut<Message extends { readonly content: readonly ContentPart[] }>(
  message: Message,
): Message {
  const pages = message.content.flatMap((part) =>
    part.type === "browser-page" && part.sessionId === noBrowserSessionId ? [part] : [],
  );
  if (pages.length === 0) return message;
  return {
    ...message,
    content: [
      ...message.content.filter((part) => !pages.some((page) => page === part)),
      ...pages.map(({ title, url }) => ({
        type: "text" as const,
        text: [title, url].filter(Boolean).join("\n"),
      })),
    ],
  };
}
