import { presentClientIssue } from "@opensteer/client/feedback";
import { InlineFailure } from "./notice.js";
import { classifyClientFailure, type ClientScope } from "@opensteer/client/connections";
import { hostMessageOutbox } from "@opensteer/client/host";
import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import type { ContentPart } from "@opensteer/core";
import {
  addWaitingDraftFiles,
  followWaitingDraft,
  hydrateWaitingDraft,
  isSettledInputMutationError,
  messageAuthorName,
  messageTooLong,
  mutationIdempotencyKey,
  openWaitingDraft,
  reloadWaitingDraft,
  removeWaitingDraftPart,
  setWaitingDraftText,
  waitingDraftOutgoing,
  waitingDraftAwaits,
  waitingDraftSave,
  waitingMessageRows,
  waitingMove,
  waitingSwitches,
  type MessageEntry,
  type ThreadPlacementOption,
  type ThreadSummary,
  type TranscriptEntry,
  type HostClient,
  type WaitingDraft,
  type WaitingInput,
  type WaitingMessageEditor,
} from "@opensteer/client/host";
import { TranscriptMessage } from "./agent-activity.js";
import { useStagedAttachments } from "./attachments/use-staged-attachments.js";
import type { ComposerEditorControl } from "./composer-editor.js";
import { ComposerField } from "./composer-field.js";
import { personalReferenceCandidates, useReferencePicker } from "./composer-reference-picker.js";
import { Icon, type IconName } from "./icon.js";
import { EditedMark } from "./message-revisions.js";
import {
  sendMessageCommand,
  storageUnavailable,
  type PendingSubmission,
} from "../host/message-outbox.js";

/** A longer list shows what is next in line and folds the rest. */
const foldAfter = 3;
const noLocalMessages: readonly MessageEntry[] = [];

/**
 * Everything waiting to reach the task's agent, at the foot of its
 * conversation in the order it will go: the person's own messages, drawn as
 * the bubbles they will be behind a dashed edge. Each is edited in place. An open edit outlives its message
 * leaving the line, so words typed while a Run took it are never lost.
 */
export const WaitingInputs = memo(function WaitingInputs({
  client,
  disabled,
  inputs,
  local = noLocalMessages,
  transcript,
  thread,
  placements,
  onError,
  paused,
  resumable = false,
  viewerUserId,
}: {
  readonly client: HostClient;
  /** The reader can't act here at all. Each action is otherwise the Host's to offer. */
  readonly disabled: boolean;
  readonly inputs: readonly WaitingInput[];
  readonly local?: readonly MessageEntry[];
  readonly transcript?: readonly TranscriptEntry[];
  /** What the task runs on now, which a message's own pick is told apart from. */
  readonly thread: Pick<
    ThreadSummary,
    "accessMode" | "environmentId" | "harnessInstanceId" | "modelSelection"
  >;
  readonly placements: readonly ThreadPlacementOption[];
  readonly onError: (error: unknown) => void;
  /** A Stop (or a retired engine) holds what waits, until the person goes on. */
  readonly paused: boolean;
  /**
   * The reader can go on from here: writing again or the composer's Resume
   * sends what is held, and the line says so. Its rows say Held either way.
   */
  readonly resumable?: boolean;
  readonly viewerUserId: string | null;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState<ReadonlySet<string>>(() => new Set());
  const seen = useRef(new Map<string, WaitingInput>());
  const rows = useMemo(() => {
    const here = new Set(inputs.map((input) => input.messageId));
    for (const id of seen.current.keys())
      if (!here.has(id) && !editing.has(id)) seen.current.delete(id);
    for (const input of inputs) seen.current.set(input.messageId, input);
    // Taken while open: it was at the head of the line, so it stays on top.
    const gone = [...editing].flatMap((id) => {
      const last = here.has(id) ? undefined : seen.current.get(id);
      return last
        ? [
            {
              gone: true,
              input: last,
              entry: last.entry,
              key: last.entry.clientSendKey ?? last.messageId,
            },
          ]
        : [];
    });
    return [
      ...gone,
      ...waitingMessageRows(inputs, local, transcript).map((row) => ({ ...row, gone: false })),
    ];
  }, [editing, inputs, local, transcript]);
  const switches = useMemo(
    () =>
      waitingSwitches(
        rows.map(({ entry, input, key }) => ({
          key,
          execution: input?.execution ?? entry.execution ?? null,
        })),
        thread,
        placements,
      ),
    [placements, rows, thread],
  );
  const localKeys = useRef(new Set<string>());
  localKeys.current = new Set(
    rows.flatMap((row) => (row.input === null || localKeys.current.has(row.key) ? [row.key] : [])),
  );

  if (rows.length === 0) return null;

  const folded = !expanded && inputs.length > foldAfter;
  const visible = folded
    ? rows.filter(
        (row, index) =>
          index < foldAfter - 1 ||
          localKeys.current.has(row.key) ||
          (row.input && editing.has(row.input.messageId)),
      )
    : rows;

  const act = (messageId: string, run: () => Promise<void>) => {
    if (busyId !== null || disabled) return;
    setBusyId(messageId);
    void run()
      .catch(onError)
      .finally(() => setBusyId(null));
  };
  const setOpen = (messageId: string, open: boolean) =>
    setEditing((current) => {
      if (current.has(messageId) === open) return current;
      const next = new Set(current);
      if (open) next.add(messageId);
      else next.delete(messageId);
      return next;
    });

  return (
    <section aria-label="Waiting for your agent" className="queued">
      {paused && resumable ? (
        <p className="queued__paused" role="status">
          <span aria-hidden className="queued__paused-dot" />
          Held. Press Resume to go on. What waits here goes first, before a new message.
        </p>
      ) : null}
      {visible.length > 0 ? (
        <ol className="queued__list">
          {visible.map(({ gone, input, entry, key }, index) => (
            <WaitingRow
              act={act}
              blocked={disabled || busyId !== null}
              busy={input !== null && busyId === input.messageId}
              client={client}
              disabled={disabled}
              gone={gone}
              input={input}
              message={entry}
              inputs={inputs}
              switchesTo={switches.get(key) ?? null}
              key={key}
              onOpenChange={(open) => {
                if (input) setOpen(input.messageId, open);
              }}
              held={paused}
              position={`${index + 1} of ${rows.length}`}
              viewerUserId={viewerUserId}
            />
          ))}
        </ol>
      ) : null}
      {inputs.length > foldAfter && (expanded || visible.length < rows.length) ? (
        <button
          aria-expanded={expanded}
          className="queued__more"
          onClick={() => setExpanded(!expanded)}
          type="button"
        >
          {expanded ? "Show fewer" : `Show ${rows.length - visible.length} more`}
          <Icon name="chevron-down" />
        </button>
      ) : null}
    </section>
  );
});

/**
 * Why an open edit can't simply be saved, said in its place: the message was
 * taken, it changed elsewhere, the save failed, or words sent as a new
 * message went unanswered.
 */
type EditNotice = "taken" | "changed" | "failed" | "save-unconfirmed" | "unconfirmed" | "too-long";

/** One opening of the editor on this device: its lease, and what it has under way. */
interface EditSession {
  /** Replaced when a lease that never opened is taken again; the words stay. */
  opening: Promise<WaitingMessageEditor>;
  /** Left: unmounted, or closed by the person. */
  closed: boolean;
  /** A save is out; it ends the lease, and nothing closes the editor before it answers. */
  saving: boolean;
  readonly scope: ClientScope | null;
  /** The words sent as a new message, kept under one key until the Host answers them. */
  sending: PendingSubmission | null;
}

/** The lease goes as soon as the editor holds it; one that never opened has nothing to end. */
function release(session: EditSession): void {
  void session.opening.then(
    (editor) => editor.cancel(),
    () => undefined,
  );
}

/**
 * One waiting message edited in place on this device. Opening takes its edit
 * lease, so no Run takes it meanwhile; every keystroke renews it; saving or
 * cancelling ends it, and so does leaving the task with it open. The draft is
 * bound to the version it was written against (`WaitingDraft`): untouched, it
 * follows a save made elsewhere; touched, that save is a conflict to settle.
 */
function useInPlaceEdit(
  client: HostClient,
  input: WaitingInput | null,
  gone: boolean,
  onOpenChange: (open: boolean) => void,
  trigger: RefObject<HTMLButtonElement | null>,
) {
  const [kept, setKept] = useState<WaitingDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const deploymentId = client.getSnapshot().deploymentId;
  const added = useStagedAttachments(
    kept && input && deploymentId
      ? { client, deploymentId, holder: "edit", scope: `waiting-edit:${input.messageId}` }
      : null,
  );
  const uploading = added.items.some((item) => item.part === null);
  const [notice, setNotice] = useState<Exclude<EditNotice, "taken"> | null>(null);
  const session = useRef<EditSession | null>(null);
  const field = useRef<ComposerEditorControl | null>(null);
  const returnFocus = useRef(false);
  const row = useRef<HTMLLIElement | null>(null);
  const draft =
    kept && input && !gone && !saving && notice !== "save-unconfirmed"
      ? followWaitingDraft(kept, {
          content: [{ type: "text", text: input.entry.body }, ...(input.entry.attachments ?? [])],
          revision: input.revision,
        })
      : kept;

  useEffect(
    () => () => {
      const held = session.current;
      session.current = null;
      if (!held) return;
      held.closed = true;
      if (!held.saving) release(held);
    },
    [],
  );
  // A newer version locks the field until its full body is read under the lease.
  const awaited = draft ? waitingDraftAwaits(draft) : null;
  useEffect(() => {
    const held = session.current;
    if (awaited === null || !held) return;
    let current = true;
    void held.opening
      .then((editor) => (editor.revision === awaited ? null : editor.read(awaited)))
      .then(
        (content) => {
          if (!content || !current || session.current !== held) return;
          const source = { content, revision: awaited, full: true } as const;
          setKept((kept) => (kept ? hydrateWaitingDraft(kept, source) : kept));
        },
        (error: unknown) => {
          if (current && session.current === held)
            setNotice(isConflict(error) ? "changed" : "failed");
        },
      );
    return () => {
      current = false;
    };
  }, [awaited]);
  useEffect(() => {
    if (draft || !returnFocus.current) return;
    returnFocus.current = false;
    trigger.current?.focus();
  }, [draft, trigger]);

  const open = () => {
    if (!input || session.current) return;
    const held: EditSession = {
      closed: false,
      opening: client.editWaitingMessage(input.threadId, input.messageId),
      saving: false,
      scope: client.connection.getSnapshot().scope,
      sending: null,
    };
    session.current = held;
    // The preview shows while the full body is read; it cannot be edited or saved.
    setKept(
      openWaitingDraft({
        content: [{ type: "text", text: input.entry.body }, ...(input.entry.attachments ?? [])],
        revision: input.revision,
      }),
    );
    setNotice(null);
    onOpenChange(true);
    load(held);
  };

  /** Installs the full body the lease read returns: the only words an edit opens from. */
  const load = (held: EditSession) => {
    const opening = held.opening;
    void opening.then(
      (editor) => {
        if (session.current !== held || held.opening !== opening) return;
        const source = { content: editor.content, revision: editor.revision, full: true } as const;
        setKept((draft) => (draft ? hydrateWaitingDraft(draft, source) : draft));
      },
      (error: unknown) => {
        if (session.current === held && held.opening === opening)
          setNotice(isConflict(error) ? "changed" : "failed");
      },
    );
  };

  /** Ends `held` if it is still the edit open here; a save under way ends it itself. */
  const finish = (held: EditSession | null, keepLease = false) => {
    if (!held || held.saving || session.current !== held) return;
    session.current = null;
    held.closed = true;
    // Saved, the message carries them; closed, nothing does.
    if (keepLease || held.sending) added.release(added.items.map((item) => item.localId));
    else for (const item of added.items) added.remove(item.localId);
    if (!keepLease) release(held);
    // Focus left inside the editor goes back to what opened it.
    returnFocus.current = row.current?.contains(document.activeElement) ?? false;
    setKept(null);
    setNotice(null);
    setSaving(false);
    onOpenChange(false);
  };
  const close = () => finish(session.current);

  /**
   * The draft with the words the field holds right now, including input it
   * has not reported yet; null while an IME is still composing them.
   */
  const typed = async (): Promise<WaitingDraft | null> => {
    const editor = field.current;
    if (!draft || !editor) return draft;
    const now = await editor.flushPendingInput(editor.readSnapshot().generation).catch(() => null);
    if (now?.composing) return null;
    return now && now.text !== draft.text ? setWaitingDraftText(draft, now.text) : draft;
  };

  // New uploads stay in the tray through a failed save. Include them only in the outgoing content.
  const withFiles = (current: WaitingDraft) =>
    addWaitingDraftFiles(
      current,
      added.items.flatMap((item) => (item.part ? [item.part] : [])),
    );

  /** Saves the edit in place; an unchanged one just ends. Resolves to the version now waiting. */
  const save = async (): Promise<number | null> => {
    const held = session.current;
    if (!input || !held || !draft || held.saving || held.sending) return null;
    if (draft.loading) {
      // The lease never opened: take it again; the field stays locked until its body arrives.
      if (notice === "failed") {
        held.opening = client.editWaitingMessage(input.threadId, input.messageId);
        setNotice(null);
        load(held);
      }
      return null;
    }
    held.saving = true;
    // A retry checks the attempted edit. Reading the field again could turn
    // an undo into an unchanged draft and close it without asking the Home.
    const current = notice === "save-unconfirmed" ? draft : await typed();
    held.saving = false;
    if (!current || uploading || session.current !== held) return null;
    const plan = waitingDraftSave(withFiles(current));
    if (plan === null) return null;
    if (plan.kind === "unchanged") {
      finish(held);
      return plan.revision;
    }
    if (messageTooLong(plan.content)) {
      setKept(current);
      setNotice("too-long");
      return null;
    }
    held.saving = true;
    setSaving(true);
    setNotice(null);
    // The words as sent, kept through the save, so a refusal hands them back unchanged.
    setKept(current);
    try {
      const editor = await held.opening.catch(() => {
        held.opening = client.editWaitingMessage(input.threadId, input.messageId);
        return held.opening;
      });
      const edit = await editor.save(plan.content, plan.expectedRevision);
      held.saving = false;
      // Saving ended the lease; there is nothing left to cancel.
      finish(held, true);
      return edit.revision;
    } catch (error) {
      held.saving = false;
      if (held.closed) release(held);
      else if (session.current === held) {
        setSaving(false);
        setNotice(
          !isSettledInputMutationError(error)
            ? "save-unconfirmed"
            : isConflict(error)
              ? "changed"
              : "failed",
        );
      }
      return null;
    }
  };

  /**
   * Sends the words as a new message, kept first the way the composer keeps
   * one: an answer that went missing is sent again under the same key, never
   * as a second message, and a reload sends it from the composer.
   */
  const sendAsNew = async (): Promise<void> => {
    const held = session.current;
    if (!input || !held || !draft || held.saving || held.sending || uploading) return;
    const outbox = hostMessageOutbox(client);
    if (!outbox || !held.scope) throw storageUnavailable();
    const current = await typed();
    if (!current || session.current !== held || held.saving || held.sending) return;
    // Only words built on the full body leave: never the queue's clipped preview.
    const outgoing = waitingDraftOutgoing(withFiles(current));
    if (!outgoing) return;
    const submission: PendingSubmission = {
      attachments: [],
      body: outgoing.text,
      content: [...outgoing.content],
      idempotencyKey: mutationIdempotencyKey("message"),
    };
    held.sending = submission;
    try {
      await outbox.enqueue(
        sendMessageCommand(input.threadId, {
          ...submission,
          delivery: "queue",
          execution: input.execution ?? undefined,
        }),
        { expectedLogin: held.scope },
      );
    } catch (error) {
      if (held.sending === submission) held.sending = null;
      throw error;
    }
    finish(held);
  };

  // The queue can advance on our own save before its reply arrives. If that reply
  // is lost, retry the original revision and key before offering a new message.
  let shownNotice: EditNotice | null = notice;
  if (saving) shownNotice = null;
  else if (notice !== "unconfirmed" && notice !== "save-unconfirmed") {
    if (gone) shownNotice = "taken";
    else if (draft?.conflict) shownNotice = "changed";
  }

  return {
    added,
    addFiles: (files: readonly File[]) => {
      added.add(files);
      void session.current?.opening.then(
        (opened) => opened.touch(),
        () => undefined,
      );
    },
    close,
    draft,
    field,
    notice: shownNotice,
    open,
    reload: () => {
      if (draft?.conflict) {
        setKept(reloadWaitingDraft(draft));
        setNotice(null);
      }
    },
    removePart: (index: number) => {
      if (!draft) return;
      if (notice === "too-long") setNotice(null);
      setKept(removeWaitingDraftPart(draft, index));
      void session.current?.opening.then(
        (opened) => opened.touch(),
        () => undefined,
      );
    },
    row,
    save,
    saving,
    uploading,
    sendAsNew,
    setText: (text: string) => {
      if (!draft) return;
      if (notice === "too-long") setNotice(null);
      setKept(setWaitingDraftText(draft, text));
      void session.current?.opening.then(
        (opened) => opened.touch(),
        () => undefined,
      );
    },
  };
}

function isConflict(error: unknown): boolean {
  return classifyClientFailure(error).code === "conflict";
}

function WaitingRow({
  act,
  blocked,
  busy,
  client,
  disabled,
  gone,
  held,
  input,
  inputs,
  message,
  onOpenChange,
  position,
  switchesTo,
  viewerUserId,
}: {
  readonly act: (messageId: string, run: () => Promise<void>) => void;
  readonly blocked: boolean;
  readonly busy: boolean;
  readonly client: HostClient;
  readonly disabled: boolean;
  /** No longer waiting, kept only for the edit still open on it. */
  readonly gone: boolean;
  /** Waiting behind a Stop rather than its turn. */
  readonly held: boolean;
  readonly input: WaitingInput | null;
  /** The whole line at the Home, for moving this one in it. */
  readonly inputs: readonly WaitingInput[];
  /** The AI this message switches the task to; null when it changes nothing. */
  readonly switchesTo: string | null;
  readonly message: MessageEntry;
  readonly onOpenChange: (open: boolean) => void;
  readonly position: string;
  readonly viewerUserId: string | null;
}) {
  const trigger = useRef<HTMLButtonElement | null>(null);
  const edit = useInPlaceEdit(client, input, gone, onOpenChange, trigger);
  const id = input?.messageId ?? message.id;
  const [releasedMine, setReleasedMine] = useState(false);
  if (edit.draft !== null && !releasedMine) setReleasedMine(true);
  else if (releasedMine && edit.draft === null && input?.lease.kind !== "mine")
    setReleasedMine(false);
  const heldElsewhere =
    input?.lease.kind === "other"
      ? `Being edited on ${input.lease.deviceLabel}`
      : input?.lease.kind === "mine" && edit.draft === null && !releasedMine
        ? "Being edited in another window"
        : null;
  const editable =
    input?.canEdit && heldElsewhere === null && !disabled && !gone && edit.draft === null;

  const startEditing = () => {
    if (editable && !blocked) edit.open();
  };
  // The words themselves are the way in; files, links and Show more keep their own clicks.
  const clickWords = (event: MouseEvent<HTMLLIElement>) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest(".message-fold")) return;
    if (target.closest("a, button") || window.getSelection()?.toString()) return;
    startEditing();
  };

  const files = message.attachments?.length ?? 0;
  const label =
    input === null
      ? undefined
      : `Queued message ${position}: ${input.text}${
          files === 0 ? "" : `, ${files} ${files === 1 ? "attachment" : "attachments"}`
        }`;
  const editButton = (name: string) => (
    <button
      aria-label={name}
      className="queued__action queued__action--icon"
      disabled={blocked}
      onClick={startEditing}
      ref={trigger}
      title="Edit"
      type="button"
    >
      <Icon name="pencil" />
    </button>
  );

  return (
    <li
      aria-label={label}
      className={[
        "queued__item",
        busy ? "queued__item--busy" : "",
        editable ? "queued__item--editable" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={clickWords}
      ref={edit.row}
    >
      {edit.draft && input ? (
        <InPlaceEditor
          asker={
            input.entry.author.kind === "human" && input.entry.author.userId === viewerUserId
              ? null
              : messageAuthorName(input.entry.author)
          }
          client={client}
          draft={edit.draft}
          field={edit.field}
          locked={
            edit.saving ||
            edit.notice === "unconfirmed" ||
            edit.notice === "save-unconfirmed" ||
            edit.draft.loading
          }
          added={edit.added}
          onAdd={edit.addFiles}
          onCancel={edit.close}
          onRemovePart={edit.removePart}
          onSave={() => void edit.save()}
          onText={edit.setText}
        />
      ) : (
        <TranscriptMessage
          message={message}
          queued={input !== null || message.queuePending === true}
          reveal={null}
          viewerUserId={viewerUserId}
        />
      )}
      {edit.draft ? (
        <EditStatus
          canReload={edit.draft.conflict !== null}
          canSendAsNew={
            !edit.draft.loading &&
            (edit.added.items.length > 0 || waitingDraftOutgoing(edit.draft) !== null)
          }
          disabled={blocked}
          notice={edit.notice}
          onAdd={edit.addFiles}
          onCancel={edit.close}
          onReload={edit.reload}
          onSave={() => void edit.save()}
          onSendAsNew={() => act(id, edit.sendAsNew)}
          saving={edit.saving}
          uploading={edit.uploading}
        />
      ) : null}
      {input === null && switchesTo ? (
        <div className="queued__row">
          <span className="queued__status">{switchesTo}</span>
        </div>
      ) : null}
      {input === null || edit.draft ? null : (
        <div className={heldElsewhere ? "queued__row" : "queued__row queued__row--reveal"}>
          {heldElsewhere ? (
            <>
              <span className="queued__status">{heldElsewhere}</span>
              <ReleaseAction
                disabled={blocked}
                onRelease={() => act(id, () => client.releaseWaitingMessage(input.threadId, id))}
              />
            </>
          ) : input.kind === "message" ? (
            <>
              {input.canSteer ? (
                <button
                  aria-label="Steer the current run with this message"
                  className="queued__action"
                  disabled={blocked}
                  onClick={() => act(id, () => client.steerThreadInput(input.threadId, id))}
                  title="Send into the turn under way"
                  type="button"
                >
                  <Icon name="corner-down-right" />
                  Steer
                </button>
              ) : null}
              {input.canMove
                ? (["earlier", "later"] as const).map((direction) => {
                    const before = waitingMove(inputs, id, direction);
                    return before === undefined ? null : (
                      <button
                        aria-label={`Send this message ${direction}`}
                        className="queued__action queued__action--icon"
                        disabled={blocked}
                        key={direction}
                        onClick={() =>
                          act(id, () => client.moveThreadInput(input.threadId, id, before))
                        }
                        title={direction === "earlier" ? "Move up" : "Move down"}
                        type="button"
                      >
                        <Icon name={direction === "earlier" ? "chevron-up" : "chevron-down"} />
                      </button>
                    );
                  })
                : null}
              {input.canEdit ? editButton("Edit this message") : null}
              {input.canCancel ? (
                <button
                  aria-label="Remove this message from the queue"
                  className="queued__action queued__action--icon"
                  disabled={blocked}
                  onClick={() => act(id, () => client.cancelThreadInput(input.threadId, id))}
                  title="Remove"
                  type="button"
                >
                  <Icon name="close" />
                </button>
              ) : null}
              <span className="queued__status">
                {[
                  held ? "Held" : input.next ? "Up next" : "Queued",
                  switchesTo,
                  input.waitsForBackgroundWork ? "after background work ends" : null,
                  input.waitingReason,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {input.edit ? (
                <>
                  <span aria-hidden className="waiting__sep">
                    ·
                  </span>
                  <EditedMark
                    client={client}
                    edit={input.edit}
                    messageId={id}
                    threadId={input.threadId}
                    viewerUserId={viewerUserId}
                  />
                </>
              ) : null}
            </>
          ) : null}
        </div>
      )}
    </li>
  );
}

/** Another device's edit holds the message; this frees it for the queue, or for editing here. */
function ReleaseAction({
  disabled,
  onRelease,
}: {
  readonly disabled: boolean;
  readonly onRelease: () => void;
}) {
  return (
    <button
      className="queued__action"
      disabled={disabled}
      onClick={onRelease}
      title="End that edit so this can move"
      type="button"
    >
      Release
    </button>
  );
}

/**
 * The message as an auto-growing field in its own footprint: the bubble for
 * the person's own words, a card under its author's name for anyone else's. Its files and places
 * stay as chips that can be taken off.
 */
function InPlaceEditor({
  added,
  asker,
  client,
  draft,
  field,
  locked,
  onAdd,
  onCancel,
  onRemovePart,
  onSave,
  onText,
}: {
  /** Files added in this edit, uploading or ready. */
  readonly added: ReturnType<typeof useStagedAttachments>;
  readonly onAdd: (files: readonly File[]) => void;
  /** Someone else's words are edited inside their card, under their name. */
  readonly asker: string | null;
  readonly client: HostClient;
  readonly draft: WaitingDraft;
  readonly field: RefObject<ComposerEditorControl | null>;
  /** The words are on their way, as an edit or a new message, and stay as sent. */
  readonly locked: boolean;
  readonly onCancel: () => void;
  readonly onRemovePart: (index: number) => void;
  readonly onSave: () => void;
  readonly onText: (text: string) => void;
}) {
  const hint = useId();
  const fieldElement = useRef<HTMLElement | null>(null);
  // A link is words: `@` offers references, never places, which an edit cannot add.
  const picker = useReferencePicker({
    editor: field,
    field: fieldElement,
    hostClient: null,
    links: (query) => personalReferenceCandidates(client, query),
    places: null,
  });
  const onKeyDown = (event: KeyboardEvent): boolean => {
    if (picker.keyDown(event)) return true;
    if (event.key === "Escape") {
      event.stopPropagation();
      onCancel();
      return true;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      if (!locked) onSave();
      return true;
    }
    return false;
  };
  const onPaste = (event: ClipboardEvent): boolean => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length === 0) return false;
    if (!locked) onAdd(files);
    return true;
  };
  const body = (
    <>
      {draft.parts.length + added.items.length > 0 ? (
        <div aria-label="Included with this message" className="waiting-edit__parts" role="group">
          {draft.parts.map((part, index) => {
            const name = partName(part);
            return (
              <span className="waiting-edit__part" key={`${index}:${name}`} title={name}>
                <Icon name={partIcon(part)} />
                <span className="waiting-edit__part-name">{name}</span>
                <button
                  aria-label={`Don’t include ${name}`}
                  className="waiting-edit__part-remove"
                  disabled={locked}
                  onClick={() => onRemovePart(index)}
                  title="Don’t include"
                  type="button"
                >
                  <Icon name="close" />
                </button>
              </span>
            );
          })}
          {added.items.map((item) => (
            <span
              className="waiting-edit__part"
              data-status={item.status}
              key={item.localId}
              title={item.error ?? item.name}
            >
              <Icon name={item.status === "failed" ? "alert-circle" : "paperclip"} />
              <span className="waiting-edit__part-name">{item.name}</span>
              {item.status === "uploading" ? (
                <span aria-label="Uploading" className="spinner spinner--tiny" role="img" />
              ) : null}
              <button
                aria-label={`Don’t include ${item.name}`}
                className="waiting-edit__part-remove"
                disabled={locked}
                onClick={() => added.remove(item.localId)}
                title="Don’t include"
                type="button"
              >
                <Icon name="close" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <InlineFailure>{added.notice}</InlineFailure>
      <div className="waiting-edit__entry">
        {picker.list}
        <ComposerField
          autoFocus
          className="waiting-edit__field"
          fieldAttributes={{
            "aria-describedby": hint,
            "aria-keyshortcuts": "Enter Escape",
            "aria-label": asker ? `Edit ${asker}’s message` : "Edit message",
            "aria-expanded": String(picker.expanded),
          }}
          fieldRef={(element) => {
            fieldElement.current = element;
          }}
          onBlur={picker.close}
          onChange={onText}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onSelectionChange={picker.read}
          readOnly={locked}
          ref={field}
          value={draft.text}
        />
      </div>
      <span className="visually-hidden" id={hint}>
        Enter saves, Shift+Enter starts a new line, Escape cancels.
      </span>
    </>
  );
  return asker ? (
    <div className="msg--input msg--queued waiting-edit waiting-edit--card">
      <article className="input-card">
        <header className="input-card__from">
          <span className="input-card__sender">
            <span className="input-card__name">{asker}</span>
          </span>
        </header>
        {body}
      </article>
    </div>
  ) : (
    <div className="msg--user-row waiting-edit">
      <div className="waiting-edit__bubble">{body}</div>
    </div>
  );
}

function partIcon(part: ContentPart): IconName {
  switch (part.type) {
    case "artifact":
      return part.mediaType.startsWith("image/") ? "image" : "paperclip";
    case "browser-page":
      return "globe";
    case "computer-app":
      return "app";
    case "phone":
      return "phone";
    case "text":
      return "file";
  }
}

function partName(part: ContentPart): string {
  switch (part.type) {
    case "artifact":
      return part.name;
    case "browser-page":
      return part.title || part.url;
    case "computer-app":
    case "phone":
      return part.name;
    case "text":
      return part.text;
  }
}

/**
 * Under an open edit: that it holds its place while open and the keys that
 * end it, or, when it can't be saved where it is, why and what to do instead.
 */
function EditStatus({
  canReload,
  canSendAsNew,
  disabled,
  notice,
  onAdd,
  onCancel,
  onReload,
  onSave,
  onSendAsNew,
  saving,
  uploading,
}: {
  /** A newer version came in under the words; it can replace them. */
  readonly canReload: boolean;
  readonly canSendAsNew: boolean;
  readonly disabled: boolean;
  readonly notice: EditNotice | null;
  readonly onAdd: (files: readonly File[]) => void;
  readonly onCancel: () => void;
  readonly onReload: () => void;
  readonly onSave: () => void;
  readonly onSendAsNew: () => void;
  readonly saving: boolean;
  /** A file added here is still on its way; saving waits for it. */
  readonly uploading: boolean;
}) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  if (notice && notice !== "too-long")
    return (
      <div className="queued__row waiting-edit__notice" role="alert">
        <span className="waiting-edit__notice-text">
          {notice === "taken"
            ? "Your agent took this message before you saved."
            : notice === "changed"
              ? "This message changed elsewhere before you saved."
              : notice === "unconfirmed"
                ? "Opensteer couldn’t confirm your message was sent."
                : notice === "save-unconfirmed"
                  ? "Couldn’t confirm your edit."
                  : "Couldn’t save your edit."}
        </span>
        {notice === "failed" || notice === "save-unconfirmed" ? (
          <button className="queued__action" disabled={saving} onClick={onSave} type="button">
            Try again
          </button>
        ) : notice === "unconfirmed" ? (
          <button
            className="queued__action"
            disabled={disabled}
            onClick={onSendAsNew}
            type="button"
          >
            Send again
          </button>
        ) : (
          <>
            {canReload ? (
              <button className="queued__action" onClick={onReload} type="button">
                Reload
              </button>
            ) : null}
            {canSendAsNew ? (
              <button
                className="queued__action"
                disabled={disabled || uploading}
                onClick={onSendAsNew}
                type="button"
              >
                Send as new message
              </button>
            ) : null}
          </>
        )}
        <button className="queued__action" disabled={saving} onClick={onCancel} type="button">
          {notice === "unconfirmed" ? "Close" : "Discard"}
        </button>
      </div>
    );
  return (
    <div className="queued__row waiting-edit__hint">
      <button
        aria-label="Attach files"
        className="queued__action queued__action--icon"
        disabled={saving}
        onClick={() => fileInput.current?.click()}
        title="Attach files"
        type="button"
      >
        <Icon name="paperclip" />
      </button>
      <input
        aria-hidden
        hidden
        multiple
        onChange={(event) => {
          onAdd([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
        ref={fileInput}
        tabIndex={-1}
        type="file"
      />
      {notice === "too-long" ? (
        <span role="alert">
          {
            presentClientIssue({ code: "rejected", reason: "message-too-long", done: "saved" })
              .title
          }
        </span>
      ) : (
        <span>{saving ? "Saving…" : uploading ? "Uploading files…" : "Waits while you edit"}</span>
      )}
      <span aria-hidden className="waiting-edit__keys">
        <kbd className="kbd">esc</kbd>
        <kbd className="kbd">↵</kbd>
      </span>
      <span className="waiting-edit__touch">
        <button className="queued__action" disabled={saving} onClick={onCancel} type="button">
          Cancel
        </button>
        <button
          className="queued__action"
          disabled={saving || uploading}
          onClick={onSave}
          type="button"
        >
          Save
        </button>
      </span>
    </div>
  );
}
