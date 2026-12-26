import { useState, type FormEvent } from "react";
import { taskPreviewLink, type HostClient, type TaskPreviewLink } from "@opensteer/client/host";
import { useTaskPreview } from "@opensteer/client/react";
import { Dialog } from "../dialog.js";

export function TaskPreview({
  client,
  target,
  onClose,
  onNavigate,
}: {
  client: HostClient;
  target: TaskPreviewLink;
  onClose: () => void;
  onNavigate: (link: TaskPreviewLink) => void;
}) {
  const { url, retry, heading, status } = useTaskPreview(client, target);
  const [address, setAddress] = useState(`localhost:${target.port}${target.path}${target.hash}`);
  const [invalid, setInvalid] = useState(false);
  function submit(event: FormEvent) {
    event.preventDefault();
    const next = taskPreviewLink(target.threadId, address);
    setInvalid(!next);
    if (next) onNavigate(next);
  }
  return (
    <Dialog
      large
      title="Dev server"
      labelledBy="task-preview-title"
      onClose={onClose}
      actions={
        <form className="task-preview__address" onSubmit={submit}>
          <label htmlFor="task-preview-address">Dev server</label>
          <input
            id="task-preview-address"
            autoCapitalize="off"
            spellCheck={false}
            autoComplete="off"
            value={address}
            onChange={(e) => {
              setInvalid(false);
              setAddress(e.currentTarget.value);
            }}
            aria-invalid={invalid}
          />
          <button type="button" className="btn btn--ghost" onClick={retry}>
            Reload
          </button>
        </form>
      }
    >
      <div className="task-preview">
        {invalid ? <p role="alert">Enter a local address such as localhost:5173.</p> : null}
        {url ? (
          <iframe
            key={url}
            sandbox="allow-same-origin allow-scripts allow-forms allow-modals"
            title={`Dev server on port ${target.port}`}
            referrerPolicy="no-referrer"
            src={url}
          />
        ) : (
          <div className="task-preview__status" role="status">
            {heading ? <h3>{heading}</h3> : null}
            <p>{status}</p>
          </div>
        )}
      </div>
    </Dialog>
  );
}
