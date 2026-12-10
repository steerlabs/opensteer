import {
  connectedAgentDistinctions,
  connectedAgentRosterName,
  heldThread,
  taskCanBeDone,
  taskMark,
  threadInDirectory,
  type SessionTaskView,
} from "@opensteer/client/host";
import { TaskIconEditor } from "../task-icon-editor.js";
import { ThreadTitleEditor } from "../thread-title-editor.js";
import {
  useConnectedAgents,
  useHostSelector,
  useThreadTranscriptSelector,
} from "@opensteer/client/react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import {
  assignmentPresentation,
  assignmentRequester,
  placeList,
  sameFields,
  threadRequester,
  threadStopTarget,
  taskWorkView,
  workerAssignment,
  type HostClient,
  type HostSnapshot,
  type RequesterLink,
} from "@opensteer/client/host";
import { useActionReview } from "@opensteer/client/react";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { AgentMark } from "../settings/agent-mark.js";
import { SentenceText } from "../../ui/address-text.js";
import { SidebarRestoreButton } from "../sidebar-chrome.js";
import { TaskFamilyButton } from "./task-family.js";
import { sameTaskFamilyGlance, taskFamilyGlance } from "@opensteer/client/host";
import { TaskBadge, TaskMark, WorkingRing, taskStateWords } from "./task-mark.js";
import { AreaLink } from "./area-link.js";
import { destinationPlaceKey, type WorkspaceNavigation } from "./navigation.js";
import { DrawerButton } from "./place-stage.js";
import { useTaskMark, useTaskStanding } from "./task-directory.js";
import { LivePlace } from "./viewfinder.js";
import { useBarYield } from "./bar-yield.js";
import { OtherTaskDot, TaskSwitcher } from "./task-switcher.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * The conversation's head: one bar of a fixed height holding its mark, which
 * also shows how the task is doing, its name and the menu under it, why it is
 * not plainly working when that is known, its tasks, and its own controls. The
 * way back to the conversation it works for is a quiet row above the bar, so
 * the head grows by that row instead of crowding the name. Docked beside the
 * computer the name gets the width: the computer's bar holds the way to put
 * the conversation away, and Expand and Find join the name's menu, where ⌘.
 * and ⌘F still reach them.
 */
export function ConversationHeader({
  cause,
  hostClient,
  onFind,
  onPictureYield,
  onUnfold = null,
  pageOpen = false,
  session = null,
  threadId,
  title,
  titleRef,
}: {
  /** One muted line: a real reason it waits, the failure, or why it cannot be reached. */
  readonly cause: ReactNode;
  readonly hostClient: HostClient;
  readonly onFind: () => void;
  /** Told whether the bar has had to give up the Run page's folded picture for want of room. */
  readonly onPictureYield?: (yielded: boolean) => void;
  /** Where the Run's page can stand above the conversation, its folded picture opens it there. */
  readonly onUnfold?: (() => void) | null;
  /** The Run's page stands open above the conversation, so the head carries no picture of it. */
  readonly pageOpen?: boolean;
  /**
   * A connected agent's own session: the head names that agent, by its mark and name, in place of
   * the task's, with Access to what it may use. Its icon and name are not the person's to change.
   */
  readonly session?: SessionTaskView | null;
  readonly threadId: string;
  readonly title: string;
  readonly titleRef?: React.Ref<HTMLHeadingElement>;
}) {
  const { drawer, nav, phone, work } = useWorkspace();
  const navigate = useNavigate();
  const selectConnection = useCallback(
    (snapshot: HostSnapshot) =>
      threadInDirectory(threadId, snapshot)?.externalWork?.connection.id ?? null,
    [threadId],
  );
  const connectionId = useHostSelector(hostClient, selectConnection);
  // This task's own standing and mark: another task changing never redraws its head.
  const voice = useHostSelector(hostClient, selectVoiceThreadId) === threadId;
  const standing = useTaskStanding(hostClient, threadId);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [changingIcon, setChangingIcon] = useState(false);
  const canChangeIcon = useHostSelector(hostClient, selectTaskMarksAvailable);
  const canRename = useHostSelector(hostClient, selectThreadRenameAvailable);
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
    (snapshot: HostSnapshot) => snapshot.threads.find(({ id }) => id === threadId)?.folder ?? null,
    [threadId],
  );
  const threadFolder = useHostSelector(hostClient, selectFolder);
  const barRef = useRef<HTMLDivElement | null>(null);
  const yielded = useBarYield(barRef, barRanks.picture);
  // Find given up by the bar is offered under the name instead, as it is when docked.
  const findInMenu = docked || yielded >= barRanks.find;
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
        {work ? null : drawer ? (
          <DrawerButton countYield={barRanks.count} />
        ) : (
          <SidebarRestoreButton />
        )}
        <span className="conv-header__mark" data-yield={barRanks.mark}>
          {session ? (
            <>
              <AgentMark identity={session.agent} />
              {session.state === "working" ? <WorkingRing /> : null}
            </>
          ) : (
            <>
              {voice ? (
                <Icon className="voice-thread-mark" name="waveform" />
              ) : (
                <TaskMark size={20} mark={taskMark} />
              )}
              {tone === "working" ? (
                <WorkingRing mark={taskMark} />
              ) : tone ? (
                <TaskBadge state={tone} />
              ) : null}
            </>
          )}
        </span>
        <div className="conv-header__text">
          <h1 className="conv-header__title" ref={titleRef} tabIndex={-1}>
            {editing && canRename ? (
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
            ) : (
              <button
                aria-expanded={menuOpen}
                aria-haspopup="dialog"
                aria-label={
                  session ? undefined : `${title}${tone ? `, ${taskStateWords(tone)}` : ""}`
                }
                className="conv-header__menu"
                onClick={() => setMenuOpen((value) => !value)}
                ref={menuRef}
                title={session ? undefined : title}
                type="button"
              >
                {session ? (
                  <SessionName
                    agent={session.agent}
                    connectionId={connectionId}
                    hostClient={hostClient}
                  />
                ) : (
                  <span className="conv-header__name" data-yield-name>
                    {title}
                  </span>
                )}
                <Icon className="conv-header__chevron" name="chevron-down" />
                <OtherTaskDot hostClient={hostClient} threadId={threadId} />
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
          ) : threadFolder ? (
            <p
              className="conv-header__cause conv-header__folder"
              title={`Working folder: ${threadFolder}`}
            >
              {threadFolder}
            </p>
          ) : null}
        </div>
        <div className="conv-header__end">
          {/* Only a state that asks something of the reader is said in words; the
              mark shows the rest. */}
          {tone === "needs-you" ? <span className="conv-header__state">Asking</span> : null}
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
          {session && connectionId ? (
            <button
              aria-label="Access"
              className="icon-btn conv-header__access"
              onClick={() =>
                void navigate(`/settings/external-agents/${encodeURIComponent(connectionId)}`)
              }
              title="Access"
              type="button"
            >
              <Icon name="shield" />
            </button>
          ) : null}
          {docked ? null : (
            <div className="conv-header__actions">
              {phone ? null : (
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
            </div>
          )}
        </div>
      </div>
      {changingIcon && menuRef.current && canChangeIcon ? (
        <TaskIconEditor
          anchor={menuRef.current}
          hostClient={hostClient}
          threadId={threadId}
          onClose={() => setChangingIcon(false)}
        />
      ) : null}
      {menuOpen && menuRef.current ? (
        <ConversationMenu
          actions={(confirming) => (
            <TaskActions
              key={threadId}
              onConfirming={confirming}
              onDone={() => setMenuOpen(false)}
              onChangeIcon={
                canChangeIcon && !session
                  ? () => {
                      setMenuOpen(false);
                      setChangingIcon(true);
                    }
                  : null
              }
              onRename={
                canRename && !session
                  ? () => {
                      setMenuOpen(false);
                      setEditing(true);
                    }
                  : null
              }
              threadId={threadId}
              title={title}
            />
          )}
          anchor={menuRef.current}
          label={title}
          tasks={{ hostClient, threadId }}
          view={
            findInMenu
              ? {
                  expand: docked
                    ? () => {
                        setMenuOpen(false);
                        nav.hideComputer();
                        focusAfterExpand();
                      }
                    : null,
                  find: () => {
                    setMenuOpen(false);
                    onFind();
                  },
                }
              : null
          }
          onClose={() => setMenuOpen(false)}
        />
      ) : null}
    </header>
  );
}

/**
 * A connected agent's name at the head of its session, plain as in the person's own list, with
 * the quiet word that tells it from another of the same name.
 */
function SessionName({
  agent,
  connectionId,
  hostClient,
}: {
  readonly agent: SessionTaskView["agent"];
  readonly connectionId: string | null;
  readonly hostClient: HostClient;
}) {
  const { connections } = useConnectedAgents(hostClient);
  const distinction = useMemo(
    () =>
      connectionId && connections
        ? (connectedAgentDistinctions(connections).get(connectionId) ?? null)
        : null,
    [connectionId, connections],
  );
  const name = connectedAgentRosterName(agent);
  return (
    <span className="conv-header__name" data-yield-name title={name.text}>
      <SentenceText parts={name.parts} quoteNames={false} />
      {distinction ? <span className="conv-header__distinction">{distinction}</span> : null}
    </span>
  );
}

/**
 * What gives way first when the bar runs out of room, after the name has
 * truncated to its floor: the tasks' glance (the sidebar lists them), Find
 * (offered under the name instead), the needs-you count (the sidebar shows it),
 * the mark, and last the Run page's picture, which then stands above the
 * conversation as its named row.
 */
const barRanks = { family: 1, find: 2, count: 3, mark: 4, picture: 5 } as const;

const selectVoiceThreadId = (snapshot: HostSnapshot) => snapshot.voiceThreadId;
const selectTaskMarksAvailable = (snapshot: HostSnapshot) => snapshot.taskMarksAvailable;
const selectThreadRenameAvailable = (snapshot: HostSnapshot) => snapshot.threadRenameAvailable;

function sameRequester(left: RequesterLink | null, right: RequesterLink | null): boolean {
  return left === right || (left?.threadId === right?.threadId && left?.title === right?.title);
}

/**
 * What can be done to the task on screen, under the list that switches away
 * from it: renaming, stopping it (asked once, as a task card asks), and moving
 * it to Done or back. A task handed out by someone stops
 * for good and they are told. The usual task Stop interrupts its work and the
 * tasks it waits on, and pauses their queues.
 */
const selectTranscriptRunQueue = (
  view: import("@opensteer/client/react").ThreadTranscriptSnapshot,
) => view.runQueue;

/**
 * What the task's menu says and offers, read live, since the shell around it is the stable
 * projection. The task itself decides Done, not a list row: delegated work and Done tasks past
 * the loaded pages are open here without one.
 */
function taskActionFacts(snapshot: HostSnapshot, threadId: string) {
  const assignment = workerAssignment(snapshot.assignments, threadId);
  const presentation = assignment ? assignmentPresentation(assignment, snapshot) : null;
  const held = heldThread(snapshot, threadId);
  return {
    assignmentId: assignment?.id ?? null,
    canBeDone: held !== null && taskCanBeDone(snapshot, held),
    handedOut: assignment !== null && presentation?.open === true,
    isDone: held?.doneAt != null,
    requester: assignment ? assignmentRequester(assignment, snapshot) : null,
    stopBlocked: presentation?.stopBlocked ?? null,
    thread: held,
  };
}

function TaskActions({
  onConfirming,
  onDone,
  onRename,
  onChangeIcon,
  threadId,
  title,
}: {
  /** Asking takes the whole menu, so the question is all there is to read. */
  readonly onConfirming: (asking: boolean) => void;
  readonly onDone: () => void;
  readonly onRename: (() => void) | null;
  readonly onChangeIcon: (() => void) | null;
  readonly threadId: string;
  readonly title: string;
}) {
  const { hostClient, reportActionError, setTaskDone } = useShell();
  const selectFacts = useCallback(
    (snapshot: HostSnapshot) => taskActionFacts(snapshot, threadId),
    [threadId],
  );
  const { assignmentId, canBeDone, handedOut, isDone, requester, stopBlocked, thread } =
    useHostSelector(hostClient, selectFacts, sameFields);
  const { review, ask, dismiss } = useActionReview(hostClient);
  const runQueue = useThreadTranscriptSelector(hostClient, threadId, selectTranscriptRunQueue);
  useEffect(() => {
    onConfirming(review !== null);
  }, [onConfirming, review]);
  const voice = thread?.purpose === "voice";
  const stoppable =
    handedOut ||
    (thread !== null &&
      (threadStopTarget({ runQueue, thread }) !== null ||
        (!voice && taskWorkView(thread).stoppable)));
  if (!stoppable && !canBeDone && onRename === null && onChangeIcon === null) return null;
  if (review) {
    return (
      <div className="conversation-menu__confirm" role="group" aria-label={`Stop ${title}?`}>
        <p className="task-stop__question">Stop “{title}”?</p>
        <p className="task-stop__detail">
          {review.action.kind === "stop-assignment" && requester !== null
            ? `It stops for good, and ${requester} is told. Nothing it already did is undone.`
            : review.action.kind === "stop-task"
              ? "This stops its work and the tasks it handed out. Nothing it already did is undone."
              : review.action.kind === "stop-run"
                ? "This stops the reply in progress. Nothing it already did is undone."
                : "Its run stops now and it waits for you. Nothing it already did is undone."}
        </p>
        <div className="task-stop__actions">
          <button autoFocus className="btn btn--small btn--ghost" onClick={dismiss} type="button">
            Keep working
          </button>
          <button
            className="btn btn--small btn--danger"
            onClick={() => {
              const result = review.confirm();
              onDone();
              void result.catch(reportActionError);
            }}
            type="button"
          >
            {review.action.kind === "stop-run" ? "Stop the reply" : "Stop task"}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div aria-label="This task" className="conversation-menu__actions" role="group">
      {onRename ? (
        <button
          aria-label="Rename task"
          className="picker__row"
          data-action="rename"
          type="button"
          onClick={onRename}
        >
          <span className="picker__glyph">
            <Icon name="pencil" />
          </span>
          <span className="picker__label">Rename</span>
        </button>
      ) : null}
      {onChangeIcon ? (
        <button
          aria-label="Change task icon"
          className="picker__row"
          data-action="change-icon"
          type="button"
          onClick={onChangeIcon}
        >
          <span className="picker__glyph">
            <Icon name="pencil" />
          </span>
          <span className="picker__label">Change icon…</span>
        </button>
      ) : null}
      {stoppable ? (
        <button
          aria-disabled={stopBlocked ? true : undefined}
          className="picker__row picker__row--danger"
          onClick={() => {
            if (!stopBlocked)
              ask(
                handedOut && assignmentId !== null
                  ? { kind: "stop-assignment", assignmentId }
                  : { kind: voice ? "stop-run" : "stop-task", threadId },
              );
          }}
          type="button"
        >
          <span className="picker__glyph">
            <Icon name="stop" />
          </span>
          <span className="picker__label-stack">
            <span className="picker__label">
              {voice && !handedOut ? "Stop the reply…" : "Stop task…"}
            </span>
            {stopBlocked ? <span className="picker__detail">{stopBlocked}</span> : null}
          </span>
        </button>
      ) : null}
      {canBeDone ? (
        <button
          className="picker__row"
          onClick={() => {
            onDone();
            setTaskDone(threadId, !isDone);
          }}
          type="button"
        >
          <span className="picker__glyph">
            <Icon name={isDone ? "arrow-up" : "check"} />
          </span>
          <span className="picker__label">{isDone ? "Reopen" : "Mark Done"}</span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * What is under a conversation's name: the person's tasks to switch between,
 * first, then what the view can do and the open task's own actions.
 */
function ConversationMenu({
  actions,
  anchor,
  label,
  onClose,
  tasks,
  view,
}: {
  /** The open task's own actions, last; told when one asks first. */
  readonly actions: ((asking: (on: boolean) => void) => ReactNode) | null;
  readonly anchor: HTMLElement;
  readonly label: string;
  readonly onClose: () => void;
  /** The task switcher, for the conversation open now (null on a page that is not one). */
  readonly tasks: { readonly hostClient: HostClient; readonly threadId: string | null } | null;
  /** What the header has no room for: docked beside the computer, or on a bar too narrow to hold Find. */
  readonly view: {
    readonly expand: (() => void) | null;
    readonly find: (() => void) | null;
  } | null;
}) {
  const [asking, setAsking] = useState(false);
  return (
    <Popover
      anchor={anchor}
      className="popover--conversation-menu"
      label={label}
      onClose={onClose}
      role="dialog"
    >
      <div className="conversation-menu">
        {asking || !tasks ? null : (
          <TaskSwitcher
            hostClient={tasks.hostClient}
            onChoose={onClose}
            threadId={tasks.threadId}
          />
        )}
        {asking || !view ? null : (
          <div aria-label="This conversation" className="conversation-menu__actions" role="group">
            {view.expand ? (
              <button className="picker__row" onClick={view.expand} type="button">
                <span className="picker__glyph">
                  <Icon name="expand" />
                </span>
                <span className="picker__label">Expand</span>
                <kbd aria-hidden className="kbd">
                  ⌘.
                </kbd>
              </button>
            ) : null}
            {view.find ? (
              <button className="picker__row" onClick={view.find} type="button">
                <span className="picker__glyph">
                  <Icon name="search" />
                </span>
                <span className="picker__label">Find in conversation</span>
                <kbd aria-hidden className="kbd">
                  ⌘F
                </kbd>
              </button>
            ) : null}
          </div>
        )}
        {actions ? actions(setAsking) : null}
      </div>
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
  // Docked, its name opens the menu a conversation's does, so Expand is found
  // in one place beside the computer.
  const docked = work && !phone;
  const hasMenu = docked || hostClient !== null;
  return (
    <header className="conv-header conv-header--area">
      <div className="conv-header__bar">
        {work ? null : drawer ? <DrawerButton /> : <SidebarRestoreButton />}
        {mark ? <span className="conv-header__mark">{mark}</span> : null}
        <div className="conv-header__text">
          <h1 className="conv-header__title" tabIndex={-1}>
            {hasMenu ? (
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
                {hostClient ? <OtherTaskDot hostClient={hostClient} threadId={null} /> : null}
              </button>
            ) : (
              <span className="conv-header__name conv-header__name--static">{title}</span>
            )}
          </h1>
        </div>
        {work || phone || !hostClient ? null : (
          <div className="conv-header__end">
            <div className="conv-header__actions">
              <button
                aria-label="Show computer"
                className="icon-btn"
                onClick={() => showComputer(hostClient, nav)}
                title="Show computer · ⌘."
                type="button"
              >
                <Icon name="desktop" />
              </button>
            </div>
          </div>
        )}
      </div>
      {hasMenu && menuOpen && menuRef.current ? (
        <ConversationMenu
          actions={null}
          anchor={menuRef.current}
          label={title}
          onClose={() => setMenuOpen(false)}
          tasks={hostClient ? { hostClient, threadId: null } : null}
          view={
            docked
              ? {
                  expand: () => {
                    setMenuOpen(false);
                    nav.hideComputer();
                    focusAfterExpand();
                  },
                  find: null,
                }
              : null
          }
        />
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

/** The neutral subject while a task has not started yet. */
export function NewTaskMark() {
  return <TaskMark size={20} mark={taskMark({ icon: null })} />;
}
