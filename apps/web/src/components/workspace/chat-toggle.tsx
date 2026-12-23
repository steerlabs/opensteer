import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import type { HostClient } from "@opensteer/client/host";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { conversationAt } from "./task-directory.js";
import { TaskSwitcher } from "./task-switcher.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The conversation beside the computer is put away and brought back from one
 * neutral panel button at the end of the computer's bar. While it is away, a
 * chevron beside it opens the task switcher. The button is the same element
 * open or closed, so focus stays on it through the toggle.
 */
export function ChatToggle({ hostClient }: { readonly hostClient: HostClient }) {
  const { dock } = useWorkspace();
  const { pathname } = useLocation();
  const threadId = conversationAt(pathname);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const switchRef = useRef<HTMLButtonElement | null>(null);
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    if (dock.open) setSwitching(false);
  }, [dock.open]);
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
        <button
          aria-expanded={switching}
          aria-haspopup="dialog"
          aria-label="Switch task"
          className="icon-btn chat-toggle__switch"
          onClick={() => setSwitching((open) => !open)}
          ref={switchRef}
          title="Switch task"
          type="button"
        >
          <Icon name="chevron-down" />
        </button>
      )}
      {switching && switchRef.current ? (
        <Popover
          align="end"
          anchor={switchRef.current}
          below
          className="popover--conversation-menu"
          label="Tasks"
          onClose={() => setSwitching(false)}
          role="dialog"
        >
          <div className="conversation-menu">
            <TaskSwitcher
              hostClient={hostClient}
              onChoose={() => setSwitching(false)}
              threadId={threadId}
            />
          </div>
        </Popover>
      ) : null}
    </span>
  );
}
