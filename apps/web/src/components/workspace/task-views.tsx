import { useRef, useState, type MouseEvent } from "react";
import { Link } from "react-router";
import {
  automationGlyph,
  automationName,
  automationShape,
  describeCadence,
  formatFullMoment,
  formatMoment,
  sectionAutomations,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import type { TriggerSummary } from "@opensteer/triggers";
import { automationPath, useMinuteClock } from "../../ui-utils.js";
import { machineOf, type AutomationsRead } from "../automations/use-automations.js";
import { Icon, type IconName } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import { Popover } from "../popover.js";
import type { WorkspaceNavigation } from "./navigation.js";
import { TaskGroupNamer } from "./task-group.js";

/** What the Tasks list shows: work under way, work scheduled to happen on its own, or work done. */
export type TaskView = "active" | "scheduled" | "done";

export const taskViews: readonly { readonly value: TaskView; readonly label: string }[] = [
  { value: "active", label: "Active" },
  { value: "scheduled", label: "Scheduled" },
  { value: "done", label: "Done" },
];

/** The view chosen last in this window, per Home. A reload starts again at Active. */
const lastView = new WeakMap<HostClient, TaskView>();

export function rememberedTaskView(hostClient: HostClient): TaskView {
  return lastView.get(hostClient) ?? "active";
}

export function rememberTaskView(hostClient: HostClient, view: TaskView): void {
  lastView.set(hostClient, view);
}

/** A view's name, as its choice and its list say it. */
export function taskViewLabel(view: TaskView): string {
  return taskViews.find(({ value }) => value === view)!.label;
}

/** Like the Tabs filter, show the choice beside the icon only away from the default. */
export function TaskViewSwitch({
  counts,
  onArrange,
  onChange,
  onNewGroup,
  view,
}: {
  /** How many each view holds, where known. */
  readonly counts: Partial<Record<TaskView, number>>;
  readonly onArrange: (() => void) | null;
  readonly onChange: (view: TaskView) => void;
  /** Makes a group of this name; null where this Home keeps no groups. */
  readonly onNewGroup: ((name: string) => void) | null;
  readonly view: TaskView;
}) {
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const choose = (next: TaskView) => {
    setOpen(false);
    onChange(next);
    // Focus left with the closed menu: back to the filter button, unless the person has
    // moved it somewhere since.
    requestAnimationFrame(() => {
      const at = document.activeElement;
      if (at === null || at === document.body) anchor.current?.focus();
    });
  };
  const label = taskViewLabel(view);
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Show tasks: ${label}`}
        className={`icon-btn side-head__action side-view-pick${view === "active" ? "" : " is-active"}`}
        onClick={() => setOpen(!open)}
        ref={anchor}
        title="Filter tasks"
        type="button"
      >
        <Icon name="sliders" />
        {view === "active" ? null : <span>{label}</span>}
      </button>
      {open && anchor.current ? (
        <Popover
          align="end"
          anchor={anchor.current}
          below
          className="popover--task-views"
          label="Show tasks"
          onClose={() => setOpen(false)}
        >
          <div className="picker__section">
            {taskViews.map(({ label: name, value }) => (
              <button
                aria-checked={value === view}
                className="picker__row"
                key={value}
                onClick={() => choose(value)}
                role="menuitemradio"
                type="button"
              >
                <span className="picker__check">
                  {value === view ? <Icon name="check" /> : null}
                </span>
                <span className="picker__label">{name}</span>
                {counts[value] === undefined ? null : (
                  <span className="side-tab-filter__count">{counts[value]}</span>
                )}
              </button>
            ))}
          </div>
          {onNewGroup || onArrange ? (
            <div className="picker__section">
              {onArrange ? (
                <button
                  className="picker__row"
                  onClick={() => {
                    setOpen(false);
                    onArrange();
                  }}
                  role="menuitem"
                  type="button"
                >
                  <span className="picker__check picker__check--icon">
                    <Icon name="grip" />
                  </span>
                  <span className="picker__label">Arrange tasks…</span>
                </button>
              ) : null}
              {onNewGroup ? (
                <button
                  className="picker__row"
                  data-action="new-group"
                  onClick={() => {
                    setOpen(false);
                    setNaming(true);
                  }}
                  role="menuitem"
                  type="button"
                >
                  <span className="picker__check picker__check--icon">
                    <Icon name="plus" />
                  </span>
                  <span className="picker__label">New group…</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </Popover>
      ) : null}
      {naming && onNewGroup && anchor.current ? (
        <TaskGroupNamer
          action="Create group"
          align="end"
          anchor={anchor.current}
          below
          onClose={() => setNaming(false)}
          onName={onNewGroup}
        />
      ) : null}
    </>
  );
}

/** What Scheduled lists: the person's own automations, those needing them first. */
export function scheduledAutomations(
  summaries: readonly TriggerSummary[],
  now: number,
): readonly { readonly item: TriggerSummary; readonly problem: string | null }[] {
  return sectionAutomations(summaries, now)
    .filter((section) => section.id !== "system" || section.items.some(({ problem }) => problem))
    .flatMap((section) => section.items);
}

/** A plain click opens the page beside the place in the middle; other clicks keep the link's own. */
function openBeside(event: MouseEvent<HTMLAnchorElement>, nav: WorkspaceNavigation, path: string) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  nav.openConversation(path);
}

/**
 * Scheduled's rows, in the grammar of a task's: a way to ask for a new one, the
 * automations themselves, and the full page. Each opens in the conversation
 * area, beside whatever place is in the middle.
 */
export function ScheduledRows({
  automations,
  nav,
  onNavigate,
  onNewAutomation,
  openPath,
  snapshot,
}: {
  readonly automations: AutomationsRead;
  readonly nav: WorkspaceNavigation;
  readonly onNavigate: () => void;
  readonly onNewAutomation: () => void;
  /** The conversation area's path now, to light the automation it shows. */
  readonly openPath: string;
  readonly snapshot: HostSnapshot;
}) {
  const now = useMinuteClock();
  const { error, retry, summaries } = automations;
  const items = summaries ? scheduledAutomations(summaries, now) : [];
  const link = (path: string) => ({
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      onNavigate();
      openBeside(event, nav, path);
    },
    to: nav.conversationHref(path),
  });
  return (
    <>
      <li className="side-task side-link" data-motion-key="scheduled:new">
        <button
          className="side-task__main side-link__main"
          onClick={onNewAutomation}
          title="Ask in a new task for something to happen on its own"
          type="button"
        >
          <Icon name="plus" />
          <span>Ask for an automation</span>
        </button>
      </li>
      {error ? (
        <li className="sidebar__empty" data-motion-key="scheduled:error" role="alert">
          {error}{" "}
          <button onClick={retry} type="button">
            Try again
          </button>
        </li>
      ) : summaries === null ? (
        <li className="side-list__loading" data-motion-key="scheduled:loading">
          <LoadingRows label="Loading automations" rows={2} />
        </li>
      ) : items.length === 0 ? (
        <li className="sidebar__empty" data-motion-key="scheduled:empty">
          Nothing scheduled. Ask in a task for something to happen at a time or on a schedule.
        </li>
      ) : (
        items.map(({ item, problem }) => {
          const path = automationPath(item.id);
          const open = openPath === path;
          const paused = item.status === "paused" && !problem;
          const shape = automationShape(item.source);
          const line =
            problem ??
            (paused
              ? "Paused"
              : shape === "once" && item.nextFireAt
                ? formatMoment(item.nextFireAt, now)
                : describeCadence(item.source, machineOf(snapshot, item.anchorThreadId)));
          const name = automationName(item);
          const glyph: IconName = problem ? "alert-circle" : automationGlyph[shape];
          return (
            <li
              className={[
                "side-task side-automation has-ask",
                open ? "is-filled" : paused ? "is-quiet" : "",
                problem ? "has-problem" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-motion-key={`automation:${item.id}`}
              data-voice-row={item.id}
              key={item.id}
            >
              <Link
                aria-current={open ? "page" : undefined}
                aria-label={`${name} — ${line}`}
                className="side-task__main"
                title={item.nextFireAt ? `Next: ${formatFullMoment(item.nextFireAt)}` : undefined}
                {...link(path)}
              >
                <span
                  aria-hidden
                  className="task-mark task-mark--20 side-automation__mark"
                  data-color="neutral"
                >
                  <Icon name={glyph} />
                </span>
                <span className="side-task__text">
                  <span className="side-task__title">{name}</span>
                  <span className="side-task__work">{line}</span>
                </span>
              </Link>
            </li>
          );
        })
      )}
      <li className="side-task side-link" data-motion-key="scheduled:all">
        <Link className="side-task__main side-link__main" {...link("/automations")}>
          <Icon name="list" />
          <span>All automations</span>
        </Link>
      </li>
    </>
  );
}
