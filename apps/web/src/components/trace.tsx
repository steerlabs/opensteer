import {
  Suspense,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import {
  formatDuration,
  placeReply,
  pluginReceiptOutcome,
  thoughtTitle,
  toolBody,
  traceHolds,
  type ActivityStepHead,
  type ActivityTone,
  type HostClient,
  type PlaceEntry,
  type ReasoningEntry,
  type ReplyPlace,
  type StretchRow,
  type ToolEntry,
  type TraceItem,
  type WorkGroup,
} from "@opensteer/client/host";
import {
  TranscriptImageContext,
  useTabRead,
  useToolOutput,
  useTranscriptText,
} from "@opensteer/client/react";
import { AsleepStepLine, isAsleepStep } from "./asleep-moment.js";
import { AssetImage, RetainedToolImage } from "./asset-image.js";
import { TranscriptHostClientContext } from "./attachments/message-attachments.js";
import { AppMark } from "./computer-apps/app-icons.js";
import { CopyMark } from "./copy-mark.js";
import { FileDiffView } from "./file-diff.js";
import { Icon } from "./icon.js";
import { LoadingRows } from "./loading-rows.js";
import { readableMarkdown } from "./references/readable-markdown.js";
import { SiteMark } from "./site-mark.js";
import {
  appChip,
  pageChip,
  phoneChip,
  sameChip,
  SurfaceLink,
  type ChipSurface,
} from "./surface-chips.js";
import {
  Markdown,
  Speakers,
  TranscriptBrowsers,
  TranscriptLive,
  usePersistentDisclosure,
  type TranscriptTabSource,
} from "./transcript-context.js";
import { useWindowedRows } from "./workspace/windowed-rows.js";
import { InlineFailure } from "./notice.js";

/**
 * How an agent's work is drawn, wherever it is: under a turn's status line, in
 * a subagent's pane, in a reply's Run details. Every line of it — a step, a
 * thought, a group's header, the live row, the thinking tail, a place — is one
 * `TraceLine`: a glyph in its slot, a label and its detail on one line, and
 * at the end what failed, how long it took and the chevron that opens it.
 */

/* ---- The one row ---- */

interface TraceLineProps {
  /** The glyph, or the marks, in the row's icon slot. */
  readonly icon: ReactNode;
  readonly label: ReactNode;
  readonly detail?: ReactNode;
  readonly detailKind?: ActivityStepHead["detailKind"];
  /** The step returned an error: its glyph turns amber and the row says so. */
  readonly failed?: boolean;
  /** A group's count of steps that failed, said at the end of its line. */
  readonly errors?: number;
  readonly duration?: ReactNode;
  /** The work under way: its label shimmers. */
  readonly live?: boolean;
  /**
   * How the step went. Running, its label shimmers as the live row's does while the transcript
   * is live; stopped, the line ends in a muted "stopped" unless its label already says so.
   */
  readonly tone?: ActivityTone;
  /** A closed tab, or a step there is nothing more of: drawn quieter. */
  readonly ended?: boolean;
  /** A row with nothing to open says all of itself, so it wraps rather than cutting off. */
  readonly wrap?: boolean;
  readonly open?: boolean;
  /** Given, the row is a button that opens what is under it. */
  readonly onToggle?: () => void;
  /** Given, the row is a link to the tab or app it names. */
  readonly link?: {
    readonly destination: Parameters<typeof SurfaceLink>[0]["destination"];
    readonly label: string;
    readonly title: string;
  };
  readonly className?: string;
  readonly children?: ReactNode;
}

export function TraceLine({
  icon,
  label,
  detail = "",
  detailKind = "prose",
  failed = false,
  errors = 0,
  duration = null,
  live = false,
  tone,
  ended = false,
  wrap = false,
  open = false,
  onToggle,
  link,
  className,
  children,
}: TraceLineProps) {
  const connected = useContext(TranscriptLive);
  const content = (
    <TraceLineContent
      detail={detail}
      detailKind={detailKind}
      duration={duration}
      errors={errors}
      failed={failed}
      icon={icon}
      label={label}
      live={live || (tone === "running" && connected)}
      stopped={tone === "stopped" && !saysStopped(label)}
      toggles={onToggle !== undefined}
    />
  );
  return (
    <div
      className={[
        "trace-line",
        open ? "trace-line--open" : "",
        failed ? "trace-line--failed" : "",
        ended ? "trace-line--ended" : "",
        wrap ? "trace-line--wrap" : "",
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {onToggle ? (
        <button aria-expanded={open} className="trace-line__head" onClick={onToggle} type="button">
          {content}
        </button>
      ) : link ? (
        <SurfaceLink
          className="trace-line__head"
          destination={link.destination}
          label={link.label}
          title={link.title}
        >
          {content}
        </SurfaceLink>
      ) : (
        <div className="trace-line__head">{content}</div>
      )}
      {children}
    </div>
  );
}

/** A label that already says it stopped ("Stopped. Another window…", "Research stopped"). */
function saysStopped(label: ReactNode): boolean {
  return typeof label === "string" && /\bstopped\b/iu.test(label);
}

/** The inside of a row, for a row and for the live row that draws two of them in one button. */
function TraceLineContent({
  detail,
  detailKind,
  duration,
  errors,
  failed,
  icon,
  label,
  live,
  stopped = false,
  toggles,
}: {
  readonly detail: ReactNode;
  readonly detailKind: ActivityStepHead["detailKind"];
  readonly duration: ReactNode;
  readonly errors: number;
  readonly failed: boolean;
  readonly icon: ReactNode;
  readonly label: ReactNode;
  readonly live: boolean;
  readonly stopped?: boolean;
  readonly toggles: boolean;
}) {
  return (
    <>
      <span aria-hidden className="trace-line__icon">
        {icon}
      </span>
      <span className="trace-line__text">
        <span className={live ? "trace-line__label trace-line__label--live" : "trace-line__label"}>
          {label}
        </span>
        {detail ? (
          <>
            {" "}
            <span
              className={
                detailKind === "code"
                  ? "trace-line__detail trace-line__detail--code"
                  : "trace-line__detail"
              }
            >
              {detail}
            </span>
          </>
        ) : null}
      </span>
      {failed ? <span className="trace-line__failed">failed</span> : null}
      {stopped ? <span className="trace-line__stopped">stopped</span> : null}
      {errors > 0 ? <span className="trace-line__failed">{`${errors} failed`}</span> : null}
      {duration ? <span className="trace-line__duration">{duration}</span> : null}
      {toggles ? (
        <span aria-hidden className="trace-line__chevron">
          <Icon name="chevron-right" />
        </span>
      ) : null}
    </>
  );
}

/* ---- What a turn draws ---- */

/**
 * One item of a trace that is not something the agent wrote or a subagent's
 * card: a row of work, a group, or the thinking tail. The turn draws those
 * two itself, where they stand.
 */
export function TraceItemView({
  active,
  item,
  reveal,
}: {
  /** The trace is still under way, so a thought still arriving reads as thinking. */
  readonly active: boolean;
  readonly item: TraceItem;
  /** An entry a search or a link asked to see: the group that holds it opens. */
  readonly reveal: string | null;
}) {
  switch (item.kind) {
    case "group":
      return <TraceGroup active={active} group={item.group} reveal={reveal} />;
    case "thinking":
      return <ThinkingTail label={item.label} />;
    case "row":
      return item.row.kind === "note" || item.row.kind === "subagent" ? null : (
        <TraceRow active={active} row={item.row} />
      );
  }
}

/** The line at the end of a live trace doing nothing visible: thinking, or waiting on subagents. */
function ThinkingTail({ label }: { readonly label: string }) {
  const live = useContext(TranscriptLive);
  return <TraceLine icon={<Icon name="asterisk" />} label={label} live={live} />;
}

/* ---- A group ---- */

/**
 * A stretch of work as one line. Folded it says what the stretch did; while it
 * is the work under way it is the live row instead: what is happening now,
 * shimmering, with the latest thought's line above it. Opened, its rows are
 * listed under its sentence. Closed, a step refused because its Device sleeps
 * still says so under the group's line, as it does under its own row.
 */
const TraceGroup = memo(function TraceGroup({
  active,
  group,
  reveal,
}: {
  readonly active: boolean;
  readonly group: WorkGroup;
  readonly reveal: string | null;
}) {
  const live = useContext(TranscriptLive);
  const holds = reveal !== null && traceHolds(group, reveal);
  const [open, setOpen] = usePersistentDisclosure(group.key, holds);
  useEffect(() => {
    if (holds) setOpen(true);
  }, [holds, setOpen]);
  const asleep = useMemo(
    () =>
      group.rows.flatMap((row) =>
        row.kind === "step" && row.entry.kind === "tool" && isAsleepStep(row.entry)
          ? [row.entry]
          : [],
      ),
    [group.rows],
  );
  const asleepLines = open
    ? null
    : asleep.map((tool) => <AsleepStepLine key={tool.id} tool={tool} />);
  // One button across the live row, the opened group and the folded one, so focus stays on it as
  // the reader opens the stretch or the stretch stops being the work under way.
  const now = live && !open ? group.live : null;
  return (
    <div className="trace-group">
      <div className={open ? "trace-line trace-line--open" : "trace-line"}>
        <button
          aria-expanded={open}
          className={now ? "trace-live" : "trace-line__head"}
          onClick={() => setOpen(!open)}
          type="button"
        >
          {now ? (
            <>
              {now.thought ? (
                <span className="trace-line__head trace-live__thought">
                  <TraceLineContent
                    detail=""
                    detailKind="prose"
                    duration={null}
                    errors={0}
                    failed={false}
                    icon={<Icon name="asterisk" />}
                    label={now.thought}
                    live={false}
                    toggles={false}
                  />
                </span>
              ) : null}
              <span className="trace-line__head">
                <TraceLineContent
                  detail={now.head.detail}
                  detailKind={now.head.detailKind}
                  duration={null}
                  errors={0}
                  failed={false}
                  icon={<Icon name={now.head.icon} />}
                  label={now.head.label}
                  live
                  toggles
                />
              </span>
            </>
          ) : (
            <TraceLineContent
              detail=""
              detailKind="prose"
              duration={null}
              errors={group.errors}
              failed={false}
              icon={
                group.places.length > 0 ? (
                  <span className="trace-line__marks">
                    {group.places.map((place) => (
                      <PlaceMark entry={place} key={place.id} />
                    ))}
                  </span>
                ) : (
                  <Icon name={group.icon} />
                )
              }
              label={group.summary}
              live={false}
              toggles
            />
          )}
        </button>
      </div>
      {asleepLines}
      {open ? (
        <TraceList active={active} live={live && group.live !== null} rows={group.rows} />
      ) : null}
    </div>
  );
});

/** Past this many rows a group's list draws only the rows in and near its view. */
const windowedFrom = 40;

/**
 * A group's rows, flat, in a list of bounded height that fades where it
 * scrolls. While the group is under way the list follows new rows as long as
 * the reader is at its end.
 */
function TraceList({
  active,
  live,
  rows,
}: {
  readonly active: boolean;
  readonly live: boolean;
  readonly rows: readonly StretchRow[];
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const keys = useMemo(() => rows.map((row) => row.key), [rows]);
  const pinned = useMemo(() => (focused === null ? [] : [focused]), [focused]);
  const plan = useWindowedRows({
    list: listRef,
    keys,
    estimatedHeight: 24,
    pinned,
    all: rows.length < windowedFrom,
  });
  return (
    <TraceScroll
      className="trace-list"
      follow={live}
      label="Steps"
      onBlurCapture={(event) => {
        const next = (event.relatedTarget as HTMLElement | null)?.closest<HTMLElement>(
          "[data-motion-key]",
        );
        const key =
          next && listRef.current?.contains(next) ? (next.dataset.motionKey ?? null) : null;
        setFocused((current) => (current === key ? current : key));
      }}
      onFocusCapture={(event) => {
        const key =
          (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-motion-key]")?.dataset
            .motionKey ?? null;
        setFocused((current) => (current === key ? current : key));
      }}
      scrollRef={listRef}
      watch={rows.length}
    >
      {plan.map((item, position) =>
        "spacer" in item ? (
          <div
            aria-hidden="true"
            className="trace-list__spacer"
            key={`spacer:${position}`}
            style={{ height: Math.max(0, item.spacer) }}
          />
        ) : (
          <div data-motion-key={rows[item.index]!.key} key={rows[item.index]!.key}>
            <TraceRow active={active} row={rows[item.index]!} />
          </div>
        ),
      )}
    </TraceScroll>
  );
}

/**
 * A box of bounded height that scrolls, fading at whichever edge has more
 * beyond it. Told to follow, it keeps to its end while the reader is there.
 */
function TraceScroll({
  children,
  className,
  follow,
  label,
  onBlurCapture,
  onFocusCapture,
  scrollRef,
  watch,
}: {
  readonly children: ReactNode;
  readonly className: string;
  readonly follow: boolean;
  readonly label?: string;
  readonly onBlurCapture?: FocusEventHandler<HTMLDivElement>;
  readonly onFocusCapture?: FocusEventHandler<HTMLDivElement>;
  readonly scrollRef?: RefObject<HTMLDivElement | null>;
  /** What growing should bring the box back to its end, while it follows. */
  readonly watch: unknown;
}) {
  const ownRef = useRef<HTMLDivElement | null>(null);
  const ref = scrollRef ?? ownRef;
  const following = useRef(true);
  const [fades, setFades] = useState({ bottom: false, top: false });
  const update = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    const below = element.scrollHeight - element.clientHeight - element.scrollTop;
    following.current = below <= 4;
    const top = element.scrollTop > 1;
    const bottom = below > 1;
    setFades((current) =>
      current.top === top && current.bottom === bottom ? current : { bottom, top },
    );
  }, [ref]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element && follow && following.current) element.scrollTop = element.scrollHeight;
    update();
  }, [follow, ref, update, watch]);
  return (
    <div
      aria-label={label}
      className={className}
      data-fade-bottom={fades.bottom || undefined}
      data-fade-top={fades.top || undefined}
      onBlurCapture={onBlurCapture}
      onFocusCapture={onFocusCapture}
      onScroll={update}
      ref={ref}
      role={label ? "group" : undefined}
    >
      {children}
    </div>
  );
}

/* ---- Rows ---- */

/** One row of work: a thought, a step, a place, or a background task. */
export function TraceRow({ active, row }: { readonly active: boolean; readonly row: StretchRow }) {
  switch (row.kind) {
    case "reasoning":
      return <ThoughtRow active={active} entry={row.entry} head={row.head} rowKey={row.key} />;
    case "place":
      return <PlaceRow entry={row.entry} />;
    case "task":
      return <TaskRow head={row.head} />;
    case "step":
      return row.entry.kind === "request" ? (
        <TraceLine
          detail={pluginReceiptOutcome(row.entry)}
          icon={<Icon name={row.head.icon} />}
          label={row.head.label}
          wrap
        />
      ) : (
        <StepRow entry={row.entry} head={row.head} rowKey={row.key} />
      );
  }
}

/** A background task where it started: what it runs, and for how long it ran. */
function TaskRow({ head }: { readonly head: ActivityStepHead }) {
  return (
    <TraceLine
      detail={head.detail}
      detailKind={head.detailKind}
      duration={head.duration}
      failed={head.errors > 0}
      icon={<Icon name={head.icon} />}
      label={head.label}
      tone={head.tone}
    />
  );
}

/** A tool call: what it did and to what, opening onto what went in and what came back. */
function StepRow({
  entry,
  head,
  rowKey,
}: {
  readonly entry: ToolEntry;
  readonly head: ActivityStepHead;
  readonly rowKey: string;
}) {
  const [open, setOpen] = usePersistentDisclosure(rowKey);
  return (
    <TraceLine
      detail={head.detail}
      detailKind={head.detailKind}
      duration={head.duration}
      failed={head.errors > 0}
      icon={<Icon name={head.icon} />}
      label={head.label}
      onToggle={() => setOpen(!open)}
      open={open}
      tone={head.tone}
    >
      {/* A step the Home refused because its Device sleeps says so whether or not it is open. */}
      {isAsleepStep(entry) ? <AsleepStepLine tool={entry} /> : null}
      {open ? <ToolDetail tool={entry} /> : null}
    </TraceLine>
  );
}

/**
 * A thought: its row is its own first line. Opened, the row says how long it
 * thought and the whole of it reads below, in a box that keeps to its end
 * while it is still arriving.
 */
function ThoughtRow({
  active,
  entry,
  head,
  rowKey,
}: {
  readonly active: boolean;
  readonly entry: ReasoningEntry;
  readonly head: ActivityStepHead;
  readonly rowKey: string;
}) {
  // Closed until asked: a long raw chain of thought (Claude, Pi, OpenCode) never floods the view.
  const [open, setOpen] = usePersistentDisclosure(rowKey);
  return (
    <TraceLine
      duration={open ? null : head.duration}
      icon={<Icon name="asterisk" />}
      label={open ? thoughtTitle(entry, { active }) : head.label}
      onToggle={() => setOpen(!open)}
      open={open}
      tone={head.tone}
    >
      {open ? <ThoughtBody active={active} entry={entry} /> : null}
    </TraceLine>
  );
}

/** Where a thought's text is read from, when it is not the transcript's own: a subagent's. */
export type TranscriptTextScope = {
  client: HostClient;
  threadId: string;
  nodeId: string;
  generation?: number | undefined;
};

/** Given, the thoughts drawn read their text from a subagent's own transcript. */
export const TraceTextScope = createContext<TranscriptTextScope | undefined>(undefined);

function ThoughtBody({
  active,
  entry,
}: {
  readonly active: boolean;
  readonly entry: ReasoningEntry;
}) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const scope = useContext(TraceTextScope);
  const content = useTranscriptText({
    client,
    threadId,
    ...scope,
    itemId: entry.itemId,
    revision: entry.itemRevision,
    expanded: entry.previewTruncated === true,
    preview: entry.text,
  });
  return (
    <TraceScroll
      className="trace-line__body trace-thought"
      follow={active && entry.state === "streaming"}
      watch={content.text}
    >
      <Suspense
        fallback={<p className="md-prose md-prose--plain">{readableMarkdown(content.text)}</p>}
      >
        <Markdown streaming={content.streaming} text={content.text} />
      </Suspense>
    </TraceScroll>
  );
}

/* ---- Places ---- */

/** A place a Run used, as its chip. */
export function replyPlaceChip(place: ReplyPlace): ChipSurface {
  return place.kind === "page"
    ? pageChip(place.page)
    : place.kind === "phone"
      ? phoneChip(place.phone)
      : appChip(place.app);
}

function usePlace(entry: PlaceEntry): ChipSurface {
  return useTabRead(
    useContext(TranscriptBrowsers),
    useCallback(
      (sessions: TranscriptTabSource) => replyPlaceChip(placeReply(entry, sessions)),
      [entry],
    ),
    sameChip,
  );
}

function SurfaceGlyph({ page }: { readonly page: ChipSurface }) {
  return page.phone ? (
    <Icon name="phone" />
  ) : page.app ? (
    <AppMark identity={page.app} />
  ) : (
    <SiteMark favicon={page.favicon ?? null} />
  );
}

/** A tab, app or phone as a mark beside a group's sentence. */
function PlaceMark({ entry }: { readonly entry: PlaceEntry }) {
  return <SurfaceGlyph page={usePlace(entry)} />;
}

/**
 * Where the Run began acting in a browser tab, an app or a phone: a point on
 * the trace, not a step. It names the page as it was then and opens that exact
 * tab while it is open; a closed one stays, quieter, and opens nothing.
 */
function PlaceRow({ entry }: { readonly entry: PlaceEntry }) {
  const page = usePlace(entry);
  const site = page.site !== null && page.site !== page.title ? page.site : "";
  return (
    <TraceLine
      detail={site}
      ended={page.ended}
      icon={<SurfaceGlyph page={page} />}
      label={page.title}
      link={{
        destination: page.ended ? null : page.destination,
        label: [page.title, page.site, page.ended ? "closed" : null].filter(Boolean).join(", "),
        title: page.ended
          ? "This page was closed"
          : [page.title, page.site].filter(Boolean).join(" · "),
      }}
    />
  );
}

/* ---- An open step ---- */

/** What a step took in and gave back, under its row, read in full when it is opened. */
function ToolDetail({ tool: preview }: { readonly tool: ToolEntry }) {
  const client = useContext(TranscriptHostClientContext);
  const { threadId } = useContext(Speakers);
  const detail = useToolOutput(client, threadId, preview);
  const tool = detail.tool;
  const body = useMemo(() => toolBody(tool), [tool]);
  const Section = body.collapsed ? DisclosedSection : OpenSection;
  return (
    <div className="trace-line__body trace-detail">
      <TranscriptImageContext value={client && threadId ? { client, threadId } : null}>
        {detail.images.map((image) => (
          <RetainedToolImage key={image.id} imageId={image.id} />
        ))}
        {tool.output?.images?.map((image) => (
          <AssetImage key={image.path} path={image.path} />
        ))}
      </TranscriptImageContext>
      {body.summary ? <p className="trace-detail__summary">{body.summary}</p> : null}
      {body.command ? <pre className="trace-code trace-code--command">{body.command}</pre> : null}
      {body.files.map((file, index) => (
        <FileDiffView file={file} key={`${index}:${file.path}`} />
      ))}
      {body.argumentsText ? <Section label="Input" text={body.argumentsText} /> : null}
      {detail.loading ? (
        <LoadingRows label="Loading output" rows={2} />
      ) : detail.error ? (
        <InlineFailure>
          <span>Couldn't load this output.</span>
          <button className="btn btn--small btn--ghost" onClick={detail.reload} type="button">
            Try again
          </button>
        </InlineFailure>
      ) : body.output ? (
        <Section
          copy={tool.output?.text ?? body.output}
          label={body.outputLabel}
          text={body.output}
        />
      ) : tool.state === "running" || body.summary || body.files.length > 0 ? null : (
        <span className="trace-detail__empty">No output</span>
      )}
    </div>
  );
}

function OpenSection({
  copy,
  label,
  text,
}: {
  readonly copy?: string;
  readonly label: string;
  readonly text: string;
}) {
  return (
    <div className="trace-detail__section">
      <div className="trace-detail__label">
        <span>{label}</span>
        {copy !== undefined ? <CopyMark label={`Copy ${label.toLowerCase()}`} text={copy} /> : null}
      </div>
      <pre className="trace-code">{text}</pre>
    </div>
  );
}

/** Verbatim text a reader asks for: named, and closed until then. */
function DisclosedSection({
  copy,
  label,
  text,
}: {
  readonly copy?: string;
  readonly label: string;
  readonly text: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="trace-detail__section">
      <div className="trace-detail__label">
        <button
          aria-expanded={open}
          className="trace-detail__toggle"
          onClick={() => setOpen(!open)}
          type="button"
        >
          {label}
          <span aria-hidden className="trace-line__chevron">
            <Icon name="chevron-right" />
          </span>
        </button>
        {copy !== undefined && open ? (
          <CopyMark label={`Copy ${label.toLowerCase()}`} text={copy} />
        ) : null}
      </div>
      {open ? <pre className="trace-code">{text}</pre> : null}
    </div>
  );
}

/* ---- Time ---- */

const everySecond = new Set<() => void>();
let secondTimer: number | null = null;

/** Calls `listener` once a second until the returned function is called. */
function onEachSecond(listener: () => void): () => void {
  everySecond.add(listener);
  secondTimer ??= window.setInterval(() => {
    for (const each of everySecond) each();
  }, 1_000);
  return () => {
    everySecond.delete(listener);
    if (everySecond.size === 0 && secondTimer !== null) {
      window.clearInterval(secondTimer);
      secondTimer = null;
    }
  };
}

function elapsedText(start: number, end: number | null): string {
  const elapsed = Math.max(0, (end ?? Date.now()) - start);
  // A clock that has only just started reads "0s", not "<1s".
  return end === null && elapsed < 1_000 ? "0s" : formatDuration(elapsed);
}

/**
 * How long since `since`: to `until` once that is set, else rewritten each
 * second while `live`. Every clock on screen shares one timer, and the text is
 * written into the element itself, so a ticking clock never redraws what is
 * around it. It is hidden from screen readers: in a live region it would be
 * read out each second, so whoever draws one says what it means in words.
 */
export function Elapsed({
  className = "trace-elapsed",
  live,
  since,
  until = null,
}: {
  readonly className?: string;
  readonly live: boolean;
  readonly since: string;
  readonly until?: string | null;
}) {
  const start = Date.parse(since);
  const end = until === null ? null : Date.parse(until);
  const ref = useCallback(
    (node: HTMLSpanElement | null) => {
      if (!node || !live || end !== null) return;
      const write = () => {
        // The text node React drew, so a later render writes to the one on screen.
        const shown = node.firstChild;
        const text = elapsedText(start, null);
        if (shown && shown.nodeValue !== text) shown.nodeValue = text;
      };
      write();
      return onEachSecond(write);
    },
    [end, live, start],
  );
  return (
    <span aria-hidden className={className} ref={ref}>
      {elapsedText(start, end)}
    </span>
  );
}
