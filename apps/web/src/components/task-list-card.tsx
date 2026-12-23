import { taskListView, taskStepWords } from "@opensteer/client/host";
import type { TaskList, TaskListStep } from "@opensteer/protocol";
import { memo, useId, useState } from "react";
import { Icon } from "./icon.js";

/**
 * The agent's own to-do list, above the composer: one card that changes in place as the agent
 * works. Folded it is the step under way and how many are done; it opens into every step.
 */
export const TaskListCard = memo(function TaskListCard({ list }: { readonly list: TaskList }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const view = taskListView(list);
  return (
    <section
      aria-label="To-do list"
      className={open ? "running-now running-now--open task-list" : "running-now task-list"}
    >
      {open ? (
        <ol className="running-now__list" id={listId} tabIndex={0}>
          {list.steps.map((step, index) => (
            <li
              aria-current={step === view.current ? "step" : undefined}
              className={`task-list__step task-list__step--${step.status}`}
              key={index}
            >
              <StepMark status={step.status} />
              <span>
                <span className="visually-hidden">{taskStepWords[step.status]}: </span>
                {step.text}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      <button
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        aria-label={`${view.name}. ${open ? "Hide" : "Show"} the steps`}
        className="running-now__bar"
        onClick={() => setOpen(!open)}
        type="button"
      >
        <StepMark status={view.current?.status ?? "completed"} />
        <span className="running-now__what">{open ? "To-do list" : view.line}</span>
        <span className="task-list__count">
          {view.done}/{view.total}
        </span>
        <span aria-hidden className="running-now__chevron">
          <Icon name="chevron-down" />
        </span>
      </button>
    </section>
  );
});

function StepMark({ status }: { readonly status: TaskListStep["status"] }) {
  return (
    <span aria-hidden className={`trace-line__icon task-list__mark task-list__mark--${status}`}>
      {status === "completed" ? <Icon name="check" /> : <i />}
    </span>
  );
}
