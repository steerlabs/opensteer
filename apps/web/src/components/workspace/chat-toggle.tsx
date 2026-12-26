import { useRef } from "react";
import { useLocation } from "react-router";
import type { HostClient } from "@opensteer/client/host";
import { Icon } from "../icon.js";
import { conversationAt } from "./task-directory.js";
import { TasksButton } from "./task-switcher.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The conversation beside the computer is put away and brought back from one
 * neutral panel button at the end of the computer's bar. While it is away, the
 * way to another task (`TasksButton`), which its own bar holds, stands here. The button is the
 * same element open or closed, so focus stays on it through the toggle.
 */
export function ChatToggle({ hostClient }: { readonly hostClient: HostClient }) {
  const { dock } = useWorkspace();
  const { pathname } = useLocation();
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const label = dock.open ? "Hide the conversation" : "Show the conversation";
  return (
    <span className="chat-toggle" data-chat-toggle="">
      <button
        aria-controls="workspace-conversation"
        aria-expanded={dock.open}
        aria-label={label}
        className="icon-btn chat-toggle__main"
        onClick={() => {
          if (dock.open) {
            dock.close();
            requestAnimationFrame(() => toggleRef.current?.focus());
            return;
          }
          dock.show();
          requestAnimationFrame(() =>
            document.querySelector<HTMLElement>("[data-composer-input]")?.focus(),
          );
        }}
        ref={toggleRef}
        title={label}
        type="button"
      >
        <Icon name="panel" />
      </button>
      {dock.open ? null : (
        <TasksButton hostClient={hostClient} threadId={conversationAt(pathname)} />
      )}
    </span>
  );
}
