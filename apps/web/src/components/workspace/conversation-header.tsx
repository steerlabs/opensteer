import { ThreadTitleEditor } from "../thread-title-editor.js";
import { useHostSelector, useTaskMenu, useThreadTranscriptSelector } from "@opensteer/client/react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  assignmentPresentation,
  assignmentRequester,
  managerWords,
  placeList,
  sameFields,
  stopTaskLabel,
  taskMark,
  threadRequester,
  threadStopTarget,
  workerAssignment,
  type ChatShown,
  type ExecutionComputer,
  type HostClient,
  type HostSnapshot,
  type RequesterLink,
  type TaskMenuRow,
} from "@opensteer/client/host";
import { useActionReview } from "@opensteer/client/react";
import { useShell } from "../app-shell.js";
import { computerIcon } from "../computers/device-art.js";
import { Icon, type IconName } from "../icon.js";
import { Popover } from "../popover.js";
import { SidebarRestoreButton } from "../sidebar-chrome.js";
import { TaskFamilyButton } from "./task-family.js";
import { sameTaskFamilyGlance, taskFamilyGlance } from "@opensteer/client/host";
import { ContactAvatar, TaskBadge, TaskMark, WorkingRing, taskStateWords } from "./task-mark.js";
import { AreaLink } from "./area-link.js";
import { destinationPlaceKey, type WorkspaceNavigation } from "./navigation.js";
import { DrawerButton } from "./drawer-button.js";
import { useTaskMark, useTaskStanding } from "./task-directory.js";
import { useBarYield } from "./bar-yield.js";
import { TasksButton } from "./task-switcher.js";
import { useWorkspace } from "./workspace-context.js";
import { later } from "../later.js";

const LivePlace = later(async () => (await import("./viewfinder.js")).LivePlace);

/**
 * The conversation's head: one bar of a fixed height holding its mark, which
 * also shows how the task is doing, its name and the menu under it, why it is
 * not plainly working when that is known, the tasks it handed out, and its own controls. The
 * way back to the conversation it works for is a quiet row above the bar, so
 * the head grows by that row instead of crowding the name. Docked beside the
 * computer the name gets the width: the computer's bar holds the way to put
 * the conversation away, and Expand and Find join the name's menu, where ⌘.
 * and ⌘F still reach them.
 */
export function ConversationHeader({
  cause,
  chat = null,
  computer,
  hostClient,
  onFind,
  onPictureYield,
  onUnfold = null,
  pageOpen = false,
  threadId,
  title,
  titleRef,
  voice,
}: {
  /** One muted line: a real reason it waits, the failure, or why it cannot be reached. */
  readonly cause: ReactNode;
  /** What a chat shows here, its work log or what is said in it, and the way to the other. */
  readonly chat?: ChatShown | null;
  readonly computer: ExecutionComputer | null;
  readonly hostClient: HostClient;
  readonly onFind: () => void;
  /** Told whether the bar has had to give up the Run page's folded picture for want of room. */
  readonly onPictureYield?: (yielded: boolean) => void;
  /** Where the Run's page can stand above the conversation, its folded picture opens it there. */
  readonly onUnfold?: (() => void) | null;
  /** The Run's page stands open above the conversation, so the head carries no picture of it. */
  readonly pageOpen?: boolean;
  readonly threadId: string;
  readonly title: string;
  readonly titleRef?: React.Ref<HTMLHeadingElement>;
  readonly voice: boolean;
}) {
  const { drawer, nav, phone, work } = useWorkspace();
  // This task's own standing and mark: another task changing never redraws its head.
  const standing = useTaskStanding(hostClient, threadId);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const docked = work && !phone;
  const tone = standing?.tone ?? null;
  const selectRequester = useCallback(
    (snapshot: HostSnapshot) => threadRequester(snapshot, threadId),
    [threadId],
  );
  const requester = useHostSelector(hostClient, selectRequester, sameRequester);
  const selectFamily = useCallback(
    (snapshot: HostSnapshot) => taskFamilyGlance(snapshot, threadId),
    [threadId],
  );
  const family = useHostSelector(hostClient, selectFamily, sameTaskFamilyGlance);
  const runQueue = useThreadTranscriptSelector(hostClient, threadId, selectTranscriptRunQueue);
  const selectRunId = useCallback(
    (snapshot: HostSnapshot) => {
      const thread = snapshot.threads.find(({ id }) => id === threadId);
      return thread === undefined ? null : (threadStopTarget({ runQueue, thread })?.id ?? null);
    },
    [runQueue, threadId],
  );
  const runId = useHostSelector(hostClient, selectRunId);
  const selectFolder = useCallback(
    (snapshot: HostSnapshot) => {
      const thread = snapshot.threads.find(({ id }) => id === threadId);
      // Where a chat keeps its files is nothing to say over it.
      return (!thread?.chat && thread?.folder) || null;
    },
    [threadId],
  );
  const threadFolder = useHostSelector(hostClient, selectFolder);
  const barRef = useRef<HTMLDivElement | null>(null);
  const yielded = useBarYield(barRef, barRanks.picture);
  // Find given up by the bar is offered under the name instead, as it is when docked.
  const findInMenu = docked || yielded >= barRanks.find;
  const rows = useTaskMenu(hostClient, threadId, { chat, find: findInMenu });
  // A Voice conversation with room for its own Find has nothing behind its name.
  const hasMenu = docked || computer !== null || rows.length > 0;
  useEffect(() => {
    onPictureYield?.(yielded >= barRanks.picture);
  }, [onPictureYield, yielded]);
  const taskMark = useTaskMark(hostClient, threadId);
  const requesterMark = useTaskMark(hostClient, requester?.threadId ?? null);
  return (
    <header className="conv-header">
      {requester ? (
        <nav aria-label="Task lineage" className="conv-header__trail">
          <AreaLink
            aria-label={`Back to ${requester.title}`}
            className="conv-header__back"
            title={requester.title}
            to={nav.threadPath(requester.threadId)}
          >
            <Icon name="arrow-left" />
            <TaskMark size={16} mark={requesterMark} />
            <span className="conv-header__back-title">{requester.title}</span>
          </AreaLink>
        </nav>
      ) : null}
      <div className="conv-header__bar" ref={barRef}>
        {/* In Work the place's own bar carries the way back to the sidebar. */}
        {work ? null : drawer ? <DrawerButton /> : <SidebarRestoreButton />}
        <span className="conv-header__mark" data-yield={barRanks.mark}>
          {tone === "working" ? <WorkingRing mark={taskMark} /> : null}
          {voice ? (
            <Icon className="voice-mark" name="waveform" />
          ) : chat ? (
            <ContactAvatar size={26} mark={taskMark} name={title} />
          ) : (
            <TaskMark size={20} mark={taskMark} />
          )}
          {tone ? <TaskBadge state={tone} /> : null}
        </span>
        <div className="conv-header__text">
          <h1 className="conv-header__title" ref={titleRef} tabIndex={-1}>
            {editing ? (
              <ThreadTitleEditor
                key={threadId}
                hostClient={hostClient}
                threadId={threadId}
                title={title}
                onClose={() => {
                  setEditing(false);
                  requestAnimationFrame(() => menuRef.current?.focus());
                }}
              />
            ) : !hasMenu ? (
              <span className="conv-header__name conv-header__name--static" data-yield-name>
                {title}
              </span>
            ) : (
              <button
                aria-expanded={menuOpen}
                aria-haspopup="dialog"
                aria-label={`${title}${tone ? `, ${taskStateWords(tone)}` : ""}`}
                className="conv-header__menu"
                onClick={() => setMenuOpen((value) => !value)}
                ref={menuRef}
                title={title}
                type="button"
              >
                <span className="conv-header__name" data-yield-name>
                  {title}
                </span>
                <Icon className="conv-header__chevron" name="chevron-down" />
              </button>
            )}
          </h1>
          {(cause ?? standing?.failure ?? null) ? (
            <p
              className="conv-header__cause"
              ref={(node) => {
                if (node) node.title = node.textContent ?? "";
              }}
            >
              {cause ?? standing?.failure}
            </p>
          ) : chat?.whole ? (
            <p className="conv-header__cause">{managerWords.log}</p>
          ) : threadFolder ? (
            <p
              className="conv-header__cause conv-header__folder"
              title={`Working folder: ${threadFolder}`}
            >
              {threadFolder}
            </p>
          ) : null}
          {/* In the bar, not over it: the chat turns to its log in place, so nothing else moves. */}
          {chat?.whole ? (
            <button
              className="conv-header__back"
              onClick={() => {
                // It leaves with the log, so the keyboard goes on from the name.
                menuRef.current?.focus();
                chat.show(false);
              }}
              type="button"
            >
              <Icon name="arrow-left" />
              <span className="conv-header__back-title">{managerWords.chat}</span>
            </button>
          ) : null}
        </div>
        <div className="conv-header__end">
          {runId === null || pageOpen ? null : (
            <span className="conv-header__yield" data-yield={barRanks.picture}>
              <LivePlace
                hostClient={hostClient}
                key={runId}
                onUnfold={onUnfold}
                runId={runId}
                threadId={threadId}
              />
            </span>
          )}
          {family ? (
            <span className="conv-header__yield" data-yield={barRanks.family}>
              <TaskFamilyButton
                key={threadId}
                hostClient={hostClient}
                threadId={threadId}
                glance={family}
              />
            </span>
          ) : null}
          <div className="conv-header__actions">
            <TasksButton hostClient={hostClient} threadId={threadId} />
            {docked || phone ? null : (
              <button
                aria-label="Show computer"
                className="icon-btn"
                onClick={() => showComputer(hostClient, nav)}
                title="Show computer · ⌘."
                type="button"
              >
                <Icon name="desktop" />
              </button>
            )}
            {docked ? null : (
              <button
                aria-label="Find in conversation"
                className="icon-btn"
                data-yield={barRanks.find}
                onClick={onFind}
                title="Find in conversation · ⌘F"
                type="button"
              >
                <Icon name="search" />
              </button>
            )}
          </div>
        </div>
      </div>
      {hasMenu && menuOpen && menuRef.current ? (
        <HeaderMenu anchor={menuRef.current} label={title} onClose={() => setMenuOpen(false)}>
          <TaskMenu
            chat={chat}
            computer={computer}
            hostClient={hostClient}
            key={threadId}
            onClose={() => setMenuOpen(false)}
            onExpand={
              docked
                ? () => {
                    nav.hideComputer();
                    focusAfterExpand();
                  }
                : null
            }
            onFind={onFind}
            onRename={() => setEditing(true)}
            rows={rows}
            threadId={threadId}
            title={title}
          />
        </HeaderMenu>
      ) : null}
    </header>
  );
}

/**
 * What gives way first when the bar runs out of room, after the name has
 * truncated to its floor: the tasks' glance (the sidebar lists them), Find
 * (offered under the name instead), the mark, and last the Run page's picture, which then stands above the
 * conversation as its named row.
 */
const barRanks = { family: 1, find: 2, mark: 3, picture: 4 } as const;

function sameRequester(left: RequesterLink | null, right: RequesterLink | null): boolean {
  return left === right || (left?.threadId === right?.threadId && left?.title === right?.title);
}

const selectTranscriptRunQueue = (
  view: import("@opensteer/client/react").ThreadTranscriptSnapshot,
) => view.runQueue;

/** A task someone handed out, while it can still be stopped for good; read live. */
function handedOutTask(snapshot: HostSnapshot, threadId: string) {
  const assignment = workerAssignment(snapshot.assignments, threadId);
  const presentation = assignment ? assignmentPresentation(assignment, snapshot) : null;
  return {
    assignmentId: assignment && presentation?.open ? assignment.id : null,
    requester: assignment ? assignmentRequester(assignment, snapshot) : null,
    stopBlocked: presentation?.stopBlocked ?? null,
  };
}

const rowIcons = {
  compact: "shrink",
  done: "check",
  find: "search",
  fullness: "shrink",
  log: "history",
  rename: "pencil",
} as const satisfies Record<TaskMenuRow["id"], IconName>;

function rowIcon(row: TaskMenuRow): IconName {
  if (row.id === "log" && !row.whole) return "message";
  if (row.id === "done" && row.ends) return "power";
  return row.id === "done" && !row.done ? "undo" : rowIcons[row.id];
}

/** Turning a chat off is last of all, below Expand. */
const endsChat = (row: TaskMenuRow) => row.id === "done" && row.ends;

/**
 * What can be done with the task on screen: what every app offers (`taskMenuRows`), then giving it
 * the window's width while it is docked, and stopping for good a task someone handed out. The
 * question that asks first replaces the menu until it is answered.
 */
function TaskMenu({
  chat,
  computer,
  hostClient,
  onClose,
  onExpand,
  onFind,
  onRename,
  rows,
  threadId,
  title,
}: {
  readonly chat: ChatShown | null;
  readonly computer: ExecutionComputer | null;
  readonly hostClient: HostClient;
  readonly onClose: () => void;
  readonly onExpand: (() => void) | null;
  readonly onFind: () => void;
  readonly onRename: () => void;
  readonly rows: readonly TaskMenuRow[];
  readonly threadId: string;
  readonly title: string;
}) {
  const { reportFailure, setTaskDone } = useShell();
  const selectHandedOut = useCallback(
    (snapshot: HostSnapshot) => handedOutTask(snapshot, threadId),
    [threadId],
  );
  const { assignmentId, requester, stopBlocked } = useHostSelector(
    hostClient,
    selectHandedOut,
    sameFields,
  );
  const { review, ask, dismiss } = useActionReview(hostClient);
  if (review) {
    return (
      <div className="conversation-menu__confirm" role="group" aria-label={`Stop ${title}?`}>
        <p className="task-stop__question">Stop “{title}”?</p>
        <p className="task-stop__detail">
          {requester === null
            ? "It stops for good. Nothing it already did is undone."
            : `It stops for good, and ${requester} is told. Nothing it already did is undone.`}
        </p>
        <div className="task-stop__actions">
          <button autoFocus className="btn btn--small btn--ghost" onClick={dismiss} type="button">
            Keep working
          </button>
          <button
            className="btn btn--small btn--danger"
            onClick={() => {
              const result = review.confirm();
              onClose();
              void result.catch(reportFailure("stop this task"));
            }}
            type="button"
          >
            Stop task
          </button>
        </div>
      </div>
    );
  }
  const choose = (row: Exclude<TaskMenuRow, { readonly id: "fullness" }>) => {
    onClose();
    if (row.id === "done") setTaskDone(threadId, row.done);
    else if (row.id === "rename") onRename();
    else if (row.id === "find") onFind();
    else if (row.id === "log") chat?.show(row.whole);
    else void row.compact().catch(reportFailure("compact this conversation"));
  };
  const draw = (row: TaskMenuRow) =>
    row.id === "fullness" ? (
      <MenuFact icon={rowIcons.fullness} key={row.id}>
        {row.label}
      </MenuFact>
    ) : (
      <MenuRow
        detail={row.id === "compact" ? row.detail : null}
        icon={rowIcon(row)}
        key={row.id}
        keys={row.id === "find" ? "⌘F" : null}
        label={row.label}
        onClick={() => choose(row)}
      />
    );
  return (
    <>
      {computer ? (
        <MenuFact
          icon={computerIcon(computer.glyph)}
          title={`${computer.name} · ${computer.detail}`}
        >
          Runs on {computer.name}
        </MenuFact>
      ) : null}
      <div aria-label="This task" className="conversation-menu__actions" role="group">
        {rows.map((row) => (endsChat(row) ? null : draw(row)))}
        {onExpand ? (
          <ExpandRow
            onClick={() => {
              onClose();
              onExpand();
            }}
          />
        ) : null}
        {assignmentId === null ? null : (
          <MenuRow
            danger
            detail={stopBlocked}
            disabled={stopBlocked !== null}
            icon="stop"
            label={stopTaskLabel}
            onClick={() => ask({ kind: "stop-assignment", assignmentId })}
          />
        )}
        {rows.map((row) => (endsChat(row) ? draw(row) : null))}
      </div>
    </>
  );
}

function ExpandRow({ onClick }: { readonly onClick: () => void }) {
  return <MenuRow icon="expand" keys="⌘." label="Expand" onClick={onClick} />;
}

/** A line of the menu that says something and does nothing. */
function MenuFact({
  children,
  icon,
  title,
}: {
  readonly children: ReactNode;
  readonly icon: IconName;
  readonly title?: string;
}) {
  return (
    <div className="picker__info" title={title}>
      <span className="picker__glyph">
        <Icon name={icon} />
      </span>
      <span>{children}</span>
    </div>
  );
}

function MenuRow({
  danger = false,
  detail = null,
  disabled = false,
  icon,
  keys = null,
  label,
  onClick,
}: {
  readonly danger?: boolean;
  readonly detail?: string | null;
  /** Kept readable, with why in its detail. */
  readonly disabled?: boolean;
  readonly icon: IconName;
  readonly keys?: string | null;
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      aria-disabled={disabled || undefined}
      className={danger ? "picker__row picker__row--danger" : "picker__row"}
      onClick={disabled ? undefined : onClick}
      type="button"
    >
      <span className="picker__glyph">
        <Icon name={icon} />
      </span>
      <span className="picker__label-stack">
        <span className="picker__label">{label}</span>
        {detail === null ? null : <span className="picker__detail">{detail}</span>}
      </span>
      {keys === null ? null : (
        <kbd aria-hidden className="kbd">
          {keys}
        </kbd>
      )}
    </button>
  );
}

/** What opens under a name in the head. */
function HeaderMenu({
  anchor,
  children,
  label,
  onClose,
}: {
  readonly anchor: HTMLElement;
  readonly children: ReactNode;
  readonly label: string;
  readonly onClose: () => void;
}) {
  return (
    <Popover
      anchor={anchor}
      className="popover--conversation-menu"
      label={label}
      onClose={onClose}
      role="dialog"
    >
      <div className="conversation-menu">{children}</div>
    </Popover>
  );
}

/**
 * The head of a conversation-area page that is not a conversation — New
 * task, Voice: its name, and the computer's toggle.
 */
export function AreaHeader({
  hostClient,
  mark,
  title,
}: {
  /** The personal Host, which Show computer opens. */
  readonly hostClient: HostClient | null;
  readonly mark?: ReactNode;
  readonly title: string;
}) {
  const { drawer, nav, phone, work } = useWorkspace();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  // Docked, its name opens a menu as a conversation's does, so Expand is found
  // in one place beside the computer.
  const docked = work && !phone;
  return (
    <header className="conv-header conv-header--area">
      <div className="conv-header__bar">
        {work ? null : drawer ? <DrawerButton /> : <SidebarRestoreButton />}
        {mark ? <span className="conv-header__mark">{mark}</span> : null}
        <div className="conv-header__text">
          <h1 className="conv-header__title" tabIndex={-1}>
            {docked ? (
              <button
                aria-expanded={menuOpen}
                aria-haspopup="dialog"
                className="conv-header__menu"
                onClick={() => setMenuOpen((value) => !value)}
                ref={menuRef}
                type="button"
              >
                <span className="conv-header__name">{title}</span>
                <Icon className="conv-header__chevron" name="chevron-down" />
              </button>
            ) : (
              <span className="conv-header__name conv-header__name--static">{title}</span>
            )}
          </h1>
        </div>
        {phone || !hostClient ? null : (
          <div className="conv-header__end">
            <div className="conv-header__actions">
              <TasksButton hostClient={hostClient} threadId={null} />
              {work ? null : (
                <button
                  aria-label="Show computer"
                  className="icon-btn"
                  onClick={() => showComputer(hostClient, nav)}
                  title="Show computer · ⌘."
                  type="button"
                >
                  <Icon name="desktop" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      {docked && menuOpen && menuRef.current ? (
        <HeaderMenu anchor={menuRef.current} label={title} onClose={() => setMenuOpen(false)}>
          <div className="conversation-menu__actions">
            <ExpandRow
              onClick={() => {
                setMenuOpen(false);
                nav.hideComputer();
                focusAfterExpand();
              }}
            />
          </div>
        </HeaderMenu>
      ) : null}
    </header>
  );
}

/**
 * Expanding can take away the menu's own button (Chat and a page name it only
 * while docked), so focus goes where the reader carries on: the composer, or
 * else the page's name.
 */
function focusAfterExpand() {
  requestAnimationFrame(() =>
    (
      document.querySelector<HTMLElement>("[data-composer-input]") ??
      document.querySelector<HTMLElement>(".workspace__conversation .conv-header__title")
    )?.focus(),
  );
}

/** Brings the computer back beside the conversation, at a place that still exists. */
function showComputer(hostClient: HostClient, nav: WorkspaceNavigation) {
  const keys = new Set(placeList(hostClient.getSnapshot()).map((place) => place.key));
  nav.showComputer((destination) => {
    const key = destinationPlaceKey(destination);
    return key !== null && keys.has(key);
  });
}

/** Whoever a chat will be with, before the first words. */
export function NewContactMark({ name }: { readonly name: string }) {
  return <ContactAvatar size={26} mark={taskMark({ icon: null })} name={name} />;
}

/** The neutral subject while a task has not started yet. */
export function NewTaskMark() {
  return <TaskMark size={20} mark={taskMark({ icon: null })} />;
}
