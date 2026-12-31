/** What can be done with a message, in the menu's order, and how it is grouped. */
export interface MessageAction {
  readonly group: number;
  readonly id:
    "activity" | "copy" | "copy-whole" | "edit" | "fork" | "reply" | "report" | "select" | "share";
  /** The system's own symbol for each; iOS draws SF Symbols by name. */
  readonly image:
    | "arrow.triangle.branch"
    | "arrowshape.turn.up.left"
    | "doc.on.clipboard"
    | "doc.on.doc"
    | "flag"
    | "list.bullet"
    | "pencil"
    | "selection.pin.in.out"
    | "square.and.arrow.up";
  readonly title: string;
}

export interface MessageActionOptions {
  /** This bubble is a code block: nothing to select, and its copy says so. */
  readonly code?: boolean | undefined;
  /** Given, Run details opens what the reply did on the way. */
  readonly onActivity?: (() => void) | undefined;
  /** Given, Edit from here takes the person's own message back to the composer. */
  readonly onEdit?: (() => void) | undefined;
  /** Given, Fork from here copies the task up to this message. */
  readonly onFork?: (() => void) | undefined;
  /** Given, Reply quotes the message into this conversation's composer. */
  readonly onReply?: (() => void) | undefined;
  /** What an agent wrote can be reported, by the message's id; a person's own words can't. */
  readonly reportId?: string | undefined;
  /** Its words can already be selected where they stand, as a task's can. */
  readonly selectable?: boolean | undefined;
  /** The whole reply this bubble is one part of, where it is only a part. */
  readonly whole?: string | undefined;
  /** It has words to act on; a reply of attachments alone still has its other actions. */
  readonly worded?: boolean | undefined;
}

export function messageActions(options: MessageActionOptions): readonly MessageAction[] {
  const wordless = options.worded === false;
  return [
    ...(options.onEdit === undefined
      ? []
      : [{ group: 0, id: "edit", image: "pencil", title: "Edit from here" } as const]),
    ...(options.onFork === undefined
      ? []
      : [
          {
            group: 0,
            id: "fork",
            image: "arrow.triangle.branch",
            title: "Fork from here",
          } as const,
        ]),
    ...(options.onReply === undefined
      ? []
      : [{ group: 0, id: "reply", image: "arrowshape.turn.up.left", title: "Reply" } as const]),
    ...(wordless
      ? []
      : [
          {
            group: 1,
            id: "copy",
            image: "doc.on.doc",
            title: options.code === true ? "Copy Code" : "Copy",
          } as const,
        ]),
    ...(options.whole === undefined
      ? []
      : [
          {
            group: 1,
            id: "copy-whole",
            image: "doc.on.clipboard",
            title: "Copy Whole Reply",
          } as const,
        ]),
    ...(wordless || options.code === true || options.selectable === true
      ? []
      : [{ group: 1, id: "select", image: "selection.pin.in.out", title: "Select" } as const]),
    ...(wordless
      ? []
      : [{ group: 1, id: "share", image: "square.and.arrow.up", title: "Share…" } as const]),
    ...(options.onActivity === undefined
      ? []
      : [{ group: 2, id: "activity", image: "list.bullet", title: "Run Details" } as const]),
    ...(options.reportId === undefined
      ? []
      : [{ group: 2, id: "report", image: "flag", title: "Report…" } as const]),
  ];
}
