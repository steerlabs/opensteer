import {
  isPlayableMedia,
  opensAsPage,
  pageHasScripts,
  pageLinkHelp,
  pageLinkSummary,
  pageWithoutScripts,
} from "@opensteer/shared/transcriptMedia";
import { TranscriptMedia } from "../transcript-media.js";
import { TranscriptVisual } from "../transcript-visual.js";
import { fileDeviceUpdateMessage } from "@opensteer/client/host";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { HostClient, OpenTranscriptFile, TranscriptFileState } from "@opensteer/client/host";
import { presentClientIssue } from "@opensteer/client/feedback";
import { TranscriptImageContext, useAssetImage, useFileWakeNotice } from "@opensteer/client/react";
import { fileIcon, type FileOpenInput } from "@opensteer/client/references";
import type { ThreadId } from "@opensteer/core";
import type { FileSource, PageLinks } from "@opensteer/protocol";
import { attachmentDetail } from "@opensteer/client/composer-shelf";
import { observePageVisibility, pageVisible } from "../../page-visibility.js";
import { handleModalKeyDown } from "../dialog.js";
import { saveFile } from "../file-actions.js";
import { openImageRead, useImageActions, type ImageActions } from "../image-actions.js";
import { Icon } from "../icon.js";
import { NativeBrowserOverlay } from "../native-browser-overlays.js";
import { WindowLayer } from "../window-layer.js";
import { referenceGlyphs } from "./reference-glyphs.js";
import { Unavailable } from "./unavailable.js";
import { InlineFailure } from "../notice.js";

/** Each line's height in the text view; lines are drawn only near the screen. */
export const fileLineHeight = 20;
const overscan = 40;

function pathParts(source: FileSource): { readonly name: string; readonly dir: string } {
  if (source.kind !== "path") return { name: "Attachment", dir: "" };
  const separator = Math.max(source.path.lastIndexOf("/"), source.path.lastIndexOf("\\"));
  return {
    name: source.path.slice(separator + 1) || source.path,
    dir: source.path.slice(0, Math.max(separator, 0)),
  };
}

/**
 * A file a transcript names, read through the Host, which alone decides
 * whether this reader may see it. A drawer beside the conversation on a wide
 * screen and the whole screen on a narrow one; closing it returns focus to
 * the chip that opened it.
 */
export function FileViewer({
  client,
  input,
  onClose,
  threadId,
}: {
  readonly client: HostClient;
  readonly input: FileOpenInput;
  readonly onClose: () => void;
  readonly threadId: ThreadId | null;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement | null>(null);
  const close = useRef<HTMLButtonElement | null>(null);
  const opener = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  useEffect(() => {
    close.current?.focus();
    const from = opener.current;
    return () => from?.focus();
  }, []);
  const sourceKey = JSON.stringify(input.source);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<TranscriptFileState | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setState(null);
    client.transcriptFiles.open(threadId, input.source, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setState(value);
      },
      () => {
        if (!controller.signal.aborted) setState({ status: "failed" });
      },
    );
    return () => controller.abort();
  }, [client, threadId, sourceKey, attempt]);
  const shown =
    state?.status === "unreachable" ? state.cached : state?.status === "ok" ? state : null;
  // A link to a line of it means the code.
  const page =
    state?.status === "ok" &&
    state.preview.kind === "text" &&
    opensAsPage(state) &&
    input.line === undefined &&
    client.getSnapshot().transcriptMediaAvailable === true;
  const [asCode, setAsCode] = useState(false);
  const parts = pathParts(input.source);
  // Only a run-qualified relative path distinguishes a task file from its Agent home fallback.
  const fromHome =
    shown?.resource.kind === "home" &&
    input.source.kind === "path" &&
    input.source.runId !== undefined &&
    !/^(?:[\\/]|~(?:[\\/]|$)|[a-z][a-z\d+.-]*:)/iu.test(input.source.path);
  const dir = fromHome ? (parts.dir ? `Agent home · ${parts.dir}` : "Agent home") : parts.dir;
  const name = shown?.name ? (shown.name.split(/[\\/]/u).at(-1) ?? shown.name) : parts.name;
  const retry = () => setAttempt((value) => value + 1);
  const imageRead = useMemo(
    () =>
      shown?.preview.kind === "image"
        ? openImageRead(client, threadId, {
            resource: shown.resource,
            name,
            mediaType: shown.mediaType,
          })
        : null,
    [client, name, shown, threadId],
  );
  const image = useImageActions(imageRead);
  const download = useFileDownload({
    client,
    file: shown,
    name,
    onRefreshed: setState,
    source: input.source,
    threadId,
  });
  return (
    <NativeBrowserOverlay source="file-viewer">
      <WindowLayer>
        <div
          className="file-viewer-layer"
          onKeyDown={(event) => handleModalKeyDown(event, panel.current, onClose)}
          role="presentation"
        >
          <button
            aria-label="Close file"
            className="dialog-scrim"
            onClick={onClose}
            tabIndex={-1}
            type="button"
          />
          <div
            aria-labelledby={titleId}
            aria-modal="true"
            className="file-viewer"
            ref={panel}
            role="dialog"
          >
            <header className="file-viewer__header">
              <Icon name={referenceGlyphs[fileIcon(name)]} />
              <div className="file-viewer__name">
                <h2 className="file-viewer__title" id={titleId} title={name}>
                  {name}
                </h2>
                {dir ? <FolderPath dir={dir} /> : null}
              </div>
              {page ? (
                <button
                  className="btn btn--small"
                  onClick={() => setAsCode((value) => !value)}
                  type="button"
                >
                  {asCode ? "Show page" : "Show code"}
                </button>
              ) : null}
              {image.copy ? (
                <button
                  aria-label="Copy image"
                  className="icon-btn"
                  onClick={image.copy}
                  title="Copy image"
                  type="button"
                >
                  <Icon name="copy" />
                </button>
              ) : null}
              {shown ? <DownloadButton action={download} /> : null}
              <button
                aria-label="Close"
                className="icon-btn"
                onClick={onClose}
                ref={close}
                type="button"
              >
                <Icon name="close" />
              </button>
            </header>
            <div className="file-viewer__body">
              {download.error ? <InlineFailure>{download.error}</InlineFailure> : null}
              {input.source.kind === "path" &&
              state?.status === "ok" &&
              state.preview.kind === "text" ? (
                <FileRefresh
                  key={JSON.stringify([threadId, input.source, attempt, state.resource.revision])}
                  pending={download.pending}
                  refresh={() => {
                    close.current?.focus();
                    retry();
                  }}
                />
              ) : null}
              <FileBody
                download={download}
                client={client}
                imageTarget={image.target}
                input={input}
                name={name}
                page={page && !asCode}
                retry={retry}
                state={state}
                threadId={threadId}
              />
            </div>
          </div>
          {image.menu}
        </div>
      </WindowLayer>
    </NativeBrowserOverlay>
  );
}

/** Opening a path can wake its computer. Only ask again at the reader's request. */
function FileRefresh({
  pending,
  refresh,
}: {
  readonly pending: boolean;
  readonly refresh: () => void;
}) {
  const [returned, setReturned] = useState(false);
  useEffect(() => {
    let hidden = false;
    return observePageVisibility(() => {
      if (!pageVisible()) hidden = true;
      else if (hidden) setReturned(true);
    });
  }, []);
  if (!returned) return null;
  return (
    <p className="file-viewer__banner" role="status">
      This file may have changed.
      <button className="btn btn--small" disabled={pending} onClick={refresh} type="button">
        Refresh
      </button>
    </p>
  );
}

/** The folder, cut in its middle so its root and its last folder both stay. */
function FolderPath({ dir }: { readonly dir: string }) {
  const separator = Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\"));
  const head = dir.slice(0, separator);
  const tail = dir.slice(separator);
  return (
    <span className="file-viewer__dir" title={dir}>
      <span className="file-viewer__dir-head">{head}</span>
      <span className="file-viewer__dir-tail">
        {/* An isolate keeps the right-to-left trick from reordering the path's own characters. */}
        <bdi dir="ltr">{tail}</bdi>
      </span>
    </span>
  );
}

function FileBody({
  client,
  download,
  imageTarget,
  input,
  name,
  page,
  retry,
  state,
  threadId,
}: {
  readonly client: HostClient;
  readonly download: ReturnType<typeof useFileDownload>;
  readonly imageTarget: ImageActions["target"];
  readonly input: FileOpenInput;
  readonly name: string;
  readonly page: boolean;
  readonly retry: () => void;
  readonly state: TranscriptFileState | null;
  readonly threadId: ThreadId | null;
}) {
  const waking = useFileWakeNotice(client, threadId, state === null);
  if (state === null) {
    const cached = client.transcriptFiles.cachedText(threadId, input.source);
    if (cached !== undefined)
      return (
        <>
          <p className="file-viewer__banner" role="status">
            Showing the copy you opened before. {waking}
          </p>
          <TextLines input={input} text={cached} />
        </>
      );
    return (
      <>
        {waking ? (
          <p className="file-viewer__banner" role="status">
            {waking}
          </p>
        ) : null}
        <div aria-label="Loading file" className="file-viewer__skeleton" role="status">
          {[72, 54, 88, 40, 66, 80, 48].map((width) => (
            <span key={width} style={{ width: `${width}%` }} />
          ))}
        </div>
      </>
    );
  }
  switch (state.status) {
    case "unavailable":
      if (state.offline)
        return (
          <ViewerState
            title="Computer offline"
            body="Reconnect the computer that holds this file."
            icon="help-circle"
            action={<RetryButton retry={retry} />}
          />
        );
      return <Unavailable />;
    case "update-required":
      return (
        <ViewerState
          body={fileDeviceUpdateMessage}
          icon="help-circle"
          title="Device update required"
        />
      );
    case "failed":
      return <Unavailable unloaded="this file" onRetry={retry} />;
    case "unreachable":
      return state.cached && state.cached.preview.kind === "text" ? (
        <>
          <p className="file-viewer__banner" role="status">
            Showing the copy you opened before.
            <RetryButton retry={retry} />
          </p>
          <TextLines input={input} text={state.cached.preview.text} />
        </>
      ) : (
        <Unavailable unloaded="this file" onRetry={retry} />
      );
    case "ok": {
      const { preview } = state;
      if (preview.kind === "text") {
        const code = (
          <>
            {preview.truncated ? (
              <p className="file-viewer__banner" role="status">
                <Icon name="alert-circle" />
                Showing the start of this file. Download it to see all of it.
              </p>
            ) : null}
            <TextLines input={input} text={preview.text} />
          </>
        );
        return page ? (
          <TranscriptImageContext value={{ client, threadId }}>
            <WebPage
              code={code}
              hasScripts={pageHasScripts(preview.text)}
              links={preview.pageLinks}
              onStale={() => {
                // Reopening can unmount WebPage, so its own reload would be cancelled.
                const { deploymentId } = client.getSnapshot();
                if (deploymentId)
                  void client.assetUrls?.get(deploymentId, threadId, input.source, "media", true);
                retry();
              }}
              revision={state.resource.revision}
              truncated={preview.truncated}
              source={input.source}
              title={name}
            />
          </TranscriptImageContext>
        ) : (
          code
        );
      }
      if (isPlayableMedia(state.mediaType) && client.getSnapshot().transcriptMediaAvailable)
        return (
          <TranscriptImageContext value={{ client, threadId }}>
            <TranscriptMedia
              onStale={retry}
              source={input.source}
              title={name}
              revision={state.resource.revision}
            />
          </TranscriptImageContext>
        );
      if (preview.kind === "image")
        return (
          <TranscriptImageContext value={{ client, threadId }}>
            <ViewerImage
              name={name}
              target={imageTarget}
              onStale={retry}
              revision={state.resource.revision}
              source={input.source}
            />
          </TranscriptImageContext>
        );
      return (
        <ViewerState
          action={<DownloadButton action={download} labelled />}
          body={attachmentDetail(name, state.mediaType, state.sizeBytes)}
          icon="file"
          title="This file can't be shown here"
        />
      );
    }
  }
}

/** The page itself, which runs nothing. An earlier Home serves none: then its code. */
function WebPage({
  code,
  hasScripts,
  links,
  onStale,
  revision,
  truncated,
  source,
  title,
}: {
  readonly code: ReactNode;
  readonly hasScripts: boolean;
  readonly links: PageLinks | undefined;
  readonly onStale: () => void;
  readonly revision: string;
  readonly truncated: boolean;
  readonly source: FileSource;
  readonly title: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const served = useAssetImage(source, "media");
  if (served.unsupported || (served.failed && !served.offline)) return code;
  if (served.image && served.image.revision !== revision)
    return (
      <button className="btn btn--small" onClick={onStale} type="button">
        {`Reload ${title}`}
      </button>
    );
  return (
    <>
      {hasScripts ? (
        <p className="file-viewer__banner" role="status">
          {pageWithoutScripts}
        </p>
      ) : null}
      <TranscriptVisual key={revision} fill revision={revision} source={source} title={title} />
      <div className="file-viewer__banner file-viewer__link-help">
        {pageLinkHelp}
        {links ? (
          <button
            aria-expanded={expanded}
            className="btn btn--small"
            onClick={() => setExpanded(!expanded)}
            type="button"
          >
            {expanded ? "Hide links" : "Show links"}
          </button>
        ) : null}
      </div>
      {expanded && links ? (
        <div aria-label="Page links" className="file-viewer__links" role="region" tabIndex={0}>
          {links.addresses.map((address) => (
            <bdi dir="ltr" key={address}>
              {address}
            </bdi>
          ))}
          {pageLinkSummary(links, truncated)}
        </div>
      ) : null}
    </>
  );
}

function ViewerState({
  action,
  body,
  icon,
  title,
}: {
  readonly action?: ReactNode;
  readonly body: string;
  readonly icon: "alert-circle" | "cloud-off" | "file" | "help-circle";
  readonly title: string;
}) {
  return (
    <div className="ref-unavailable" role="status">
      <Icon name={icon} />
      <p className="ref-unavailable__title">{title}</p>
      <p className="ref-unavailable__body">{body}</p>
      {action ? <div className="ref-unavailable__actions">{action}</div> : null}
    </div>
  );
}

function RetryButton({ retry }: { readonly retry: () => void }) {
  return (
    <button className="btn btn--small" onClick={retry} type="button">
      <Icon name="reload" />
      Try again
    </button>
  );
}

/** The file's lines, with the one the link names lit and a third of the way down. */
function TextLines({ input, text }: { readonly input: FileOpenInput; readonly text: string }) {
  const lines = useMemo(() => {
    const split = text.split(/\r\n|\r|\n/u);
    if (split.length > 1 && split.at(-1) === "") split.pop();
    return split;
  }, [text]);
  const widest = useMemo(() => lines.reduce((max, line) => Math.max(max, line.length), 0), [lines]);
  // A line past what loaded is never stood in for by another: say so and show the end.
  const outside = input.line !== undefined && input.line > lines.length;
  const first = input.line === undefined || outside ? null : input.line;
  const last =
    first === null ? null : Math.min(Math.max(input.endLine ?? first, first), lines.length);
  const scroller = useRef<HTMLDivElement | null>(null);
  const [range, setRange] = useState({ start: 0, end: overscan * 2 });
  const update = (top: number) => {
    const height = scroller.current?.clientHeight ?? 0;
    const start = Math.max(0, Math.floor(top / fileLineHeight) - overscan);
    const end = Math.min(lines.length, Math.ceil((top + height) / fileLineHeight) + overscan);
    setRange((held) => (held.start === start && held.end === end ? held : { start, end }));
  };
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const top = outside
      ? Math.max(0, lines.length * fileLineHeight - element.clientHeight)
      : first === null
        ? 0
        : Math.max(0, (first - 1) * fileLineHeight - element.clientHeight / 3);
    element.scrollTop = top;
    update(top);
  }, [lines, first, outside]);
  const digits = String(lines.length).length;
  return (
    <>
      {outside ? (
        <p className="file-viewer__banner" role="status">
          <Icon name="alert-circle" />
          Line {input.line} isn't in what loaded here.
        </p>
      ) : null}
      <div
        aria-label="File contents"
        className="file-viewer__text"
        onScroll={(event) => update(event.currentTarget.scrollTop)}
        ref={scroller}
        role="region"
        style={{ "--gutter-digits": digits } as CSSProperties}
        tabIndex={0}
      >
        <div
          className="file-viewer__lines"
          style={{
            height: lines.length * fileLineHeight,
            width: `calc(${widest + digits}ch + 6ch)`,
          }}
        >
          {lines.slice(range.start, range.end).map((line, index) => {
            const number = range.start + index + 1;
            const target = first !== null && last !== null && number >= first && number <= last;
            return (
              <div
                aria-current={target && number === first ? "location" : undefined}
                className={target ? "file-line file-line--target" : "file-line"}
                data-line={number}
                key={number}
                style={{ top: (number - 1) * fileLineHeight }}
              >
                <span className="file-line__number">{number}</span>
                <span className="file-line__text">{line}</span>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

/**
 * The image the open already minted (it seeds the shared image store). A later
 * mint naming another revision opens the file again, so Download stays on what is shown.
 */
function ViewerImage({
  name,
  onStale,
  revision,
  source,
  target,
}: {
  readonly name: string;
  readonly target: ImageActions["target"];
  readonly onStale: () => void;
  readonly revision: string;
  readonly source: FileSource;
}) {
  const [original, setOriginal] = useState(false);
  const image = useAssetImage(source, original ? "original" : "preview");
  const stale = image.image !== null && image.image.revision !== revision;
  useEffect(() => {
    if (stale) onStale();
  }, [stale]);
  return (
    <>
      <div
        aria-label={name}
        className={
          original ? "file-viewer__image file-viewer__image--original" : "file-viewer__image"
        }
        // Focusable so the keyboard can scroll an original and open its menu.
        tabIndex={0}
        {...target}
      >
        {image.failed ? (
          <ViewerState
            body={
              image.updateRequired ? fileDeviceUpdateMessage : "Its preview couldn't be loaded."
            }
            icon="help-circle"
            title={name}
          />
        ) : image.image && !stale ? (
          <img alt={name} key={image.retry} onError={image.onError} src={image.image.source} />
        ) : (
          <span aria-label="Loading image" className="spinner" role="status" />
        )}
      </div>
      <p className="file-viewer__banner">
        <button
          aria-pressed={original}
          className="btn btn--small btn--ghost"
          onClick={() => setOriginal(!original)}
          type="button"
        >
          <Icon name={original ? "fit" : "expand"} />
          {original ? "Fit" : "Original"}
        </button>
      </p>
    </>
  );
}

/** The header and the file body offer the same download, including while it is in progress. */
function useFileDownload({
  client,
  file,
  name,
  onRefreshed,
  source,
  threadId,
}: {
  readonly client: HostClient;
  readonly file: OpenTranscriptFile | null;
  readonly name: string;
  readonly onRefreshed: (state: TranscriptFileState) => void;
  readonly source: FileSource;
  readonly threadId: ThreadId | null;
}) {
  const [pending, setPending] = useState(false);
  /** How much of a large file is here, in percent. */
  const [share, setShare] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<OpenTranscriptFile | null>(null);
  useEffect(() => {
    setPending(false);
    setShare(null);
    if (!file) setError(null);
    return () => {
      active.current = null;
    };
  }, [file]);
  const download = () => {
    if (!file || active.current) return;
    active.current = file;
    setPending(true);
    setError(null);
    void client.transcriptFiles
      .readCurrent(threadId, source, file, (current) => {
        if (active.current === file) setShare(null);
        return client.transcriptFiles.whole(threadId, current, (there) => {
          if (active.current === file) setShare(Math.floor(there * 100));
        });
      })
      .then(({ file: current, refreshed, result }) => {
        if (active.current === file && refreshed?.status === "ok") onRefreshed(refreshed);
        if (result.status !== "ok") {
          if (active.current === file)
            setError(
              result.status === "unavailable"
                ? presentClientIssue({ code: "access-lost" }).title
                : result.status === "update-required"
                  ? fileDeviceUpdateMessage
                  : presentClientIssue({ code: "rejected", action: "download this file" }).title,
            );
          return;
        }
        saveFile(result.bytes, current.name.split(/[\\/]/u).at(-1) ?? name);
      })
      .catch(() => {
        if (active.current === file)
          setError(presentClientIssue({ code: "rejected", action: "download this file" }).title);
      })
      .finally(() => {
        if (active.current !== file) return;
        active.current = null;
        setPending(false);
        setShare(null);
      });
  };
  return { download, error, pending, share };
}

function DownloadButton({
  action: { download, pending, share },
  labelled = false,
}: {
  readonly action: ReturnType<typeof useFileDownload>;
  readonly labelled?: boolean;
}) {
  return (
    <button
      aria-busy={pending}
      aria-label={labelled ? undefined : "Download"}
      className={labelled ? "btn" : "icon-btn"}
      disabled={pending}
      onClick={download}
      title="Download"
      type="button"
    >
      <Icon name="download" />
      {labelled || share !== null
        ? share !== null
          ? `${share}%`
          : pending
            ? "Downloading…"
            : "Download"
        : null}
    </button>
  );
}
