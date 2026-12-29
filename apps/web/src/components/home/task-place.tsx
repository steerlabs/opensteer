import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isAbsoluteThreadFolder, type TaskGroupView } from "@opensteer/core";
import { folderName, newTaskPlace, taskGroupOffer, type HostClient } from "@opensteer/client/host";
import { ComputerMenu, chosenComputer, type ComputerPickerOptions } from "../computer-picker.js";
import { Icon } from "../icon.js";
import { Popover } from "../popover.js";
import { usePopUps } from "../pop-up.js";
import { runAction, popUpOutcome } from "../use-action.js";
import { TaskGroupChoices, TaskGroupNamer } from "../workspace/task-group.js";

interface TaskPlaceProps {
  /** The composer, which the line is the base of. */
  readonly children: ReactNode;
  readonly computer: ComputerPickerOptions;
  readonly folder: string | null;
  readonly group: TaskGroupView | null;
  readonly groups: readonly TaskGroupView[] | null | undefined;
  /** Where it goes is no choice, so the line is not there. */
  readonly hidden?: boolean;
  readonly hostClient: HostClient;
  readonly onClearFolder: () => void;
  readonly onGroup: (groupId: string | null) => void;
  readonly startingEnvironmentIds: ReadonlySet<string> | undefined;
}

/**
 * Where the task being written will go, as the base its composer stands on: "Run on Mac mini
 * in Sales", each name a menu. Without a choice to offer, the composer stands alone, in the same
 * element, so a line that arrives late never takes the words or the caret from under the person.
 */
export function TaskPlace(props: TaskPlaceProps) {
  const { children, computer, folder, group, groups, hidden } = props;
  const parts = hidden
    ? []
    : newTaskPlace({ computers: computer.computers, folder, group, groups });
  return (
    <div className="task-place">
      {children}
      {parts.length > 0 ? (
        <div aria-label="Where this task starts" className="task-place__line" role="group">
          {parts.map((part) => (
            <span className="task-place__part" key={part.kind}>
              {part.lead === null ? null : <span>{part.lead}</span>}
              {part.kind === "group" ? (
                <GroupName {...props} name={part.name} />
              ) : part.kind === "computer" ? (
                <ComputerName {...props} name={part.name} />
              ) : (
                <FolderName {...props} name={part.name} />
              )}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

type NameProps = TaskPlaceProps & { readonly name: string };

/** One name of the line, or the offer of one, and the menu it opens under itself. */
function PlaceName({
  children,
  className = "",
  icon,
  label,
  offer = false,
  title,
  words,
}: {
  readonly children: (anchor: HTMLElement, close: () => void) => ReactNode;
  readonly className?: string;
  readonly icon?: ReactNode;
  readonly label: string;
  /** Nothing is chosen: its words are what can be done, led by a plus, not a name to change. */
  readonly offer?: boolean;
  /** All of the name, where the line may not have the room for it. */
  readonly title?: string;
  readonly words: string;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className={`task-place__name ${offer ? "is-offer" : className}`}
        onClick={() => setOpen((value) => !value)}
        ref={anchor}
        title={title}
        type="button"
      >
        {offer ? <Icon name="plus" /> : icon}
        <span className="task-place__words">{words}</span>
        {offer ? null : <Icon name="chevron-down" />}
      </button>
      {open && anchor.current ? children(anchor.current, () => setOpen(false)) : null}
    </>
  );
}

/** The group's name, or while it is in none the offer of one: one button, so it keeps the focus. */
function GroupName({
  group,
  groups,
  hostClient,
  name,
  onGroup,
}: TaskPlaceProps & { readonly name: string | null }) {
  const popUps = usePopUps();
  const groupId = group?.id ?? null;
  // Moves on with every group chosen here, even the one the task is in, every group it is put in
  // elsewhere, even the one it left, every group asked for, and when the line goes: only the last
  // of them stands.
  const turn = useRef(0);
  useLayoutEffect(
    () => () => {
      turn.current += 1;
    },
    [groupId],
  );
  // The page as it is when the group is made, not as it was when it was asked for.
  const choose = useRef(onGroup);
  useLayoutEffect(() => {
    choose.current = onGroup;
  });
  const make = (next: string) => {
    const asked = ++turn.current;
    void runAction(hostClient, {
      label: "make this group",
      done: "made",
      happened: "this group was made",
      execute: () => hostClient.createTaskGroup(next),
    }).then((outcome) => {
      popUpOutcome(popUps)(outcome);
      // Gone elsewhere, or another group chosen since: the new one is made, and moves nobody.
      if (outcome.kind === "confirmed" && turn.current === asked) choose.current(outcome.value);
    });
  };
  const put = (id: string | null) => {
    turn.current += 1;
    if (id !== groupId) onGroup(id);
  };
  const words = name ?? taskGroupOffer(null).label;
  return (
    <PlaceName
      label={name === null ? words : `Group: ${name}`}
      offer={name === null}
      words={words}
      {...(name === null ? {} : { title: name })}
    >
      {(anchor, close) => (
        <GroupMenu
          anchor={anchor}
          groupId={groupId}
          groups={groups ?? []}
          onClose={close}
          onGroup={put}
          onMake={make}
        />
      )}
    </PlaceName>
  );
}

/** The groups, and in their place the name of a new one once that is chosen. */
function GroupMenu({
  anchor,
  groupId,
  groups,
  onClose,
  onGroup,
  onMake,
}: {
  readonly anchor: HTMLElement;
  readonly groupId: string | null;
  readonly groups: readonly TaskGroupView[];
  readonly onClose: () => void;
  readonly onGroup: (groupId: string | null) => void;
  readonly onMake: (name: string) => void;
}) {
  const [naming, setNaming] = useState(false);
  return naming ? (
    <TaskGroupNamer action="Create group" anchor={anchor} below onClose={onClose} onName={onMake} />
  ) : (
    <Popover anchor={anchor} below label="Group" onClose={onClose}>
      <TaskGroupChoices
        groupId={groupId}
        groups={groups}
        onChoose={(id) => {
          onClose();
          onGroup(id);
        }}
        onNewGroup={() => setNaming(true)}
      />
    </Popover>
  );
}

function ComputerName({ computer, folder, name, startingEnvironmentIds }: NameProps) {
  const { selected } = computer.computers;
  if (!selected) return null;
  const { label, title, unavailable } = chosenComputer(selected, startingEnvironmentIds);
  if (folder !== null && !isAbsoluteThreadFolder(folder))
    return (
      <span className="task-place__words" title={title}>
        {name}
      </span>
    );
  return (
    <PlaceName
      className={unavailable ? "is-unavailable" : ""}
      label={label}
      title={title}
      words={name}
    >
      {(anchor, close) => <ComputerMenu {...computer} anchor={anchor} below onClose={close} />}
    </PlaceName>
  );
}

/**
 * The folder a page or an app asked for, by its own name, and the way out. Its whole path is in
 * its menu, its tooltip and its label.
 */
function FolderName({ name, onClearFolder }: NameProps) {
  return (
    <PlaceName
      className="is-folder"
      icon={<Icon name="folder" />}
      label={`Folder: ${name}`}
      title={name}
      words={folderName(name)}
    >
      {(anchor, close) => (
        <Popover
          anchor={anchor}
          below
          className="task-place__folders"
          label="Folder"
          onClose={close}
        >
          <div className="picker__section">
            <button
              aria-checked
              className="picker__row"
              onClick={close}
              role="menuitemradio"
              type="button"
            >
              <span className="picker__check">
                <Icon name="check" />
              </span>
              {/* Its name, as the line says it, and under it where it is. */}
              <span className="picker__label-stack">
                <span className="picker__label">{folderName(name)}</span>
                <span className="picker__detail">{name}</span>
              </span>
            </button>
            <button
              aria-checked={false}
              className="picker__row"
              onClick={() => {
                close();
                onClearFolder();
              }}
              role="menuitemradio"
              type="button"
            >
              <span className="picker__check" />
              <span className="picker__label">Agent home</span>
            </button>
          </div>
        </Popover>
      )}
    </PlaceName>
  );
}
