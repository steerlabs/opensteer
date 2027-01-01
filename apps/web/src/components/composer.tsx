import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import { ActionNotDone, failureWords } from "./use-action.js";

const isNotDone = (error: unknown) => error instanceof ActionNotDone;
import {
  changedTaskDraft,
  sameWorkspaceTarget,
  type DraftPick,
  type WorkspaceDraftTarget,
} from "@opensteer/client/host";
import {
  clientScopeKey,
  type ClientConnection,
  type ClientScope,
} from "@opensteer/client/connections";
import {
  dictationLabels,
  dictationView,
  dictationStartLabel,
  joinDictationText,
  type DictationSelection,
} from "@opensteer/client/dictation";
import { DictationStatus, DictationLive, useDictation } from "./dictation.js";
import { useMainComputerAway, useResumeDelay, useVoiceOn } from "@opensteer/client/react";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  use,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import { HostToComeContext } from "../desktop/host-to-come.js";
import { type ArtifactContentPart, type PlaceContentPart } from "@opensteer/core";
import type { HarnessCommand } from "@opensteer/protocol";
import type { PendingSubmission } from "../host/message-outbox.js";
import { mutationIdempotencyKey, type HostClient, type PlaceItem } from "@opensteer/client/host";
import { collectComposerTokens, type ComposerSnapshot } from "@opensteer/client/references";
import { pickablePlaces } from "@opensteer/client/composer-shelf";
import type { ComposerChange, ComposerEditorControl } from "./composer-editor.js";
import { ComposerField } from "./composer-field.js";
import {
  useReferencePicker,
  type ComposerFiles,
  type ComposerLinkCandidate,
} from "./composer-reference-picker.js";
import type { ComposerContext, ContextChip } from "./workspace/composer-context.js";
import { AttachMenu } from "./workspace/place-picker.js";
import { useFocusRescue } from "./workspace/occupant-marks.js";
import { ComposerShelf, focusLastPiece } from "./composer-shelf/composer-shelf.js";
import { useComposerShelf } from "./composer-shelf/use-composer-shelf.js";
import {
  draftFile,
  sameDraftFiles,
  useStagedAttachments,
  type AttachmentTarget,
} from "./attachments/use-staged-attachments.js";
import { composerDrafts, type ComposerDraft, type ReturnedToDraft } from "./composer-drafts.js";
import { composerFold, FoldRow, FoldToFit } from "./fold-to-fit.js";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";
import { canvasFont, textWidth } from "./text-width.js";
import { ComposerNotice } from "./composer-notices.js";

/**
 * A message this one answers, named by its exact source id. The excerpt and
 * attribution are shown to the reader; only the id travels with the send, so
 * the Host resolves the quote from authorized history rather than from text a
 * client assembled.
 */
export interface ComposerQuote {
  /** Who said it, as the transcript already names them. */
  readonly attribution: string;
  /** A short, visible piece of the quoted message — never the authorization. */
  readonly excerpt: string;
  readonly messageId: string;
}

/** What a send carries beside its words. */
export interface ComposerSubmission {
  /** `auto` reaches the agent while it works; `queue` waits for its reply to end. */
  readonly delivery: "auto" | "queue";
  /** The draft's pick as it was sent, to clear with the draft. */
  readonly pick?: DraftPick | undefined;
  readonly scope: ClientScope | null;
  readonly compaction?: import("@opensteer/core").CompactionSendChoice;
  /** The places the message includes — pages, Mac apps, phones — as the draft held them. */
  readonly places: readonly PlaceContentPart[];
  /** Uploaded files, in the order the person added them. */
  readonly attachments: readonly ArtifactContentPart[];
  readonly idempotencyKey: string;
  readonly draftRevision?: string;
  /** The exact source message this one answers, when the reader quoted one. */
  readonly quotedMessageId?: string;
}

/** What to do with a message written while the agent works, on its button's menu. */
const sendChoices = [
  { delivery: "auto", detail: "It reads this while it works", keys: "↵", label: "Send now" },
  { delivery: "queue", detail: "Wait for this reply to end", keys: "⌘↵", label: "Queue" },
] as const;

/** A message handed back to the composer, such as a queued one taken back to be reworded. */
export interface ComposerRestore {
  readonly attachments?: readonly ArtifactContentPart[];
  /**
   * Places the message carried, every one, as chips. An empty array is a
   * choice too: the draft carries nothing and does not follow the page.
   */
  readonly places?: readonly PlaceContentPart[];
  readonly key: number;
  /**
   * A report the reader chose to ask about. It joins the composer as a chip
   * they can remove; it never becomes draft text, because words typed by a
   * person and words published by an agent are not the same authorization.
   */
  readonly quote?: ComposerQuote | null;
  readonly text: string;
}

interface ComposerProps {
  /** A long conversation sat idle: the next send summarizes it first. */
  summarizeFirst?: boolean;
  dictationScope?: string;
  hidden?: boolean;
  variant?: "conversation" | "work";
  /**
   * No AI is chosen yet: the footer's "Choose AI" is the primary action, so
   * the send button stays away until there is something to send with.
   */
  settingsRequired?: boolean;
  /**
   * References `@` can write into the words, for a query; each is inserted as
   * its Markdown link. Without it `@` offers places only.
   */
  references?: ((query: string) => readonly ComposerLinkCandidate[]) | null | undefined;
  /** The chosen engine's commands and skills, which `/` lists at the start of the message. */
  commands?: readonly HarnessCommand[] | undefined;
  /** The task's folder, whose files `@` finds. */
  files?: ComposerFiles | null | undefined;
  /** Where attached files are uploaded; without it the composer takes words only. */
  attachments?: AttachmentTarget | null | undefined;
  autoFocus?: boolean;
  /**
   * The draft's places: what it carries beside its words, and the list `+` and
   * `@` attach from. Without it the composer takes words and files only.
   */
  placeContext?: { readonly context: ComposerContext; readonly hostClient: HostClient } | null;
  disabled?: boolean;
  connection?: ClientConnection;
  readOnly?: boolean;
  footerExtras?: ReactNode;
  /** Chat's voice button, beside Send. */
  voice?: ReactNode;
  /**
   * The editable field, published so a surface that took the keyboard away —
   * the AI picker's review, a Find panel — can give it back to the words.
   */
  inputRef?: React.RefObject<HTMLElement | null> | undefined;
  /** Edit put the message back into this draft and removed its own button. */
  focusAfterEdit?: boolean;
  /**
   * Where this draft is kept. Fixed for the life of a composer: a parent that
   * shows another draft mounts another composer, and its place context with it.
   */
  draftKey?: string | null | undefined;
  workspaceTarget?: WorkspaceDraftTarget | undefined;
  /**
   * Whether anything is in this composer: words, files, a quote, or a send
   * still in flight. A surface that another route may replace asks for this
   * before it takes the composer away.
   */
  onHoldingChange?: ((holding: boolean) => void) | undefined;
  /** The person clicks into the field, writes or dictates. Restoring focus or a draft does nothing. */
  onWrite?: (() => void) | undefined;
  /** Invoked when the reader presses Escape in the textarea (e.g. to return focus to docked action options). */
  onEscape?: (() => void) | undefined;
  onReloadDraft?: () => void;
  onSaveApart?:
    | ((
        draft: Pick<ComposerDraft, "text" | "quote" | "files" | "places" | "workspaceTarget">,
        current: () => boolean,
      ) => Promise<boolean>)
    | undefined;
  /**
   * Keeps the message on this device, which sends it. False leaves the draft as it is. A
   * rejection from `act` is said in the action owner's words; anything else as a message this
   * device couldn't keep.
   */
  onSend: (body: string, submission: ComposerSubmission) => Promise<boolean | void>;
  /** The person's last message, which Up brings back into an empty field. */
  lastMessage?: (() => string | null) | undefined;
  onStop?: (() => Promise<void>) | undefined;
  /**
   * Goes on after a stop or a failure. Offered in Send's place, and by Enter, while
   * nothing runs and nothing is written: writing a message goes on too.
   */
  onResume?: (() => Promise<void>) | undefined;
  placeholder: string;
  /**
   * Whom the message goes to, for the field to name — "Ask Opensteer…",
   * "Reply to Friday dinner…" — with the name shortened to fit. With a place
   * attached it asks about that place, when the longer form fits whole.
   */
  recipient?: ComposerRecipient | null;
  /** Why nothing can be sent or attached right now; the draft stays editable. */
  sendBlocked?: string | null | undefined;
  /**
   * What it runs on is still being read, which passes by itself. Enter pressed meanwhile is kept,
   * and sends once as soon as that is known.
   */
  gettingReady?: boolean;
  /** Each new value joins the draft once, ahead of what is there. */
  restore?: ComposerRestore | null;
  /** Shows the stop affordance while a run is executing. */
  running?: boolean;
  sendLabel?: string;
  /** Names what Stop stops, where more than one thing on screen can be stopped. */
  stopLabel?: string;
  /** A Stop already asked for and not yet confirmed by the Run ending. */
  stopping?: boolean;
}

/** The words before a recipient's name, and the name: "Reply to" · "Friday dinner". */
export interface ComposerRecipient {
  readonly lead: string;
  readonly name: string;
}

const nothingSending: ReadonlySet<string> = new Set();
const noPlaces: readonly PlaceItem[] = [];
/** The composer's one line while files wait for the connection; each piece says its own part. */
const filesWaitLine = presentClientIssue({ code: "preparation-required" }).detail ?? "";

/**
 * The message composer: auto-growing textarea, Enter to send (Shift+Enter for
 * a newline, IME-safe), and independent send/stop actions. Given an upload
 * target it also takes files, chosen, pasted or dropped, and holds the send
 * until every one of them is on the Host.
 *
 * Given somewhere to keep it, a message whose answer never came stays above
 * the field as it was sent, and only "Send again" sends it, under the same
 * key. What is typed meanwhile is a separate, later message.
 */
export function Composer({
  dictationScope = "composer",
  hidden = false,
  variant = "work",
  settingsRequired = false,
  attachments = null,
  autoFocus,
  placeContext = null,
  references = null,
  commands,
  files,
  disabled = false,
  connection,
  readOnly = false,
  footerExtras,
  voice,
  inputRef,
  focusAfterEdit = false,
  draftKey = null,
  workspaceTarget,
  onHoldingChange,
  onWrite,
  onEscape,
  onSend,
  lastMessage,
  onReloadDraft,
  onSaveApart,
  summarizeFirst = false,
  onStop,
  onResume,
  placeholder,
  recipient = null,
  restore = null,
  running = false,
  sendBlocked: blocked = null,
  gettingReady = false,
  sendLabel = "Send message",
  stopLabel = "Stop the run",
  stopping: runStopping = false,
}: ComposerProps) {
  const [saved] = useState(() => (draftKey ? composerDrafts.read(draftKey) : null));
  const editorEditId = useRef(saved?.editId);
  const draftSave = useRef(Promise.resolve());
  const editorFields = useRef({
    text: saved?.text ?? "",
    quote: saved?.quote ?? null,
    places: saved?.places,
    workspaceTarget: saved?.workspaceTarget,
    refusal: saved?.refusal !== undefined,
  });
  const [draft, setDraft] = useState(saved?.text ?? "");
  const { controller: dictation, snapshot: speech } = useDictation();
  const onCall = useVoiceOn();
  const instance = useId();
  const owner = `${dictationScope}/${instance}`;
  const view = dictationView(speech, owner);
  const dictating = view.phase !== "idle" && view.phase !== "downloading";
  const preview = view.preview;
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const ownerDraft = useMemo(() => ({ text: "" }), [owner]);
  ownerDraft.text = draft;
  const baseSelection = useRef<DictationSelection | null>(null);
  /** The words as they were under a dictation preview, to come back to if it is cancelled. */
  const dictationBase = useRef<ComposerSnapshot | null>(null);
  const waitingSend = useRef(false);
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  const currentlyHidden = useRef(hidden);
  currentlyHidden.current = hidden;
  useEffect(() => {
    if (hidden) dictation?.leave(owner);
    return () => dictation?.leave(owner);
  }, [dictation, owner, hidden]);

  const [quote, setQuote] = useState<ComposerQuote | null>(saved?.quote ?? null);
  const context = placeContext?.context ?? null;
  const freezeContext = useEffectEvent(() => context?.freeze());
  const [attachOpen, setAttachOpen] = useState(false);
  const attachRef = useRef<HTMLButtonElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [requestingStop, setRequestingStop] = useState(false);
  const stopping = requestingStop || runStopping;
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | null>(saved?.refusal ?? null);
  const [staleDraft, setStaleDraft] = useState(false);
  const [draftUnsaved, setDraftUnsaved] = useState<boolean | "changed">(() => {
    // Reopening a draft held only in this window restores its words without a new save.
    if (!draftKey || !composerDrafts.isUnsaved(draftKey)) return false;
    return composerDrafts.changed(draftKey, saved) ? "changed" : true;
  });
  const sending = nothingSending;
  const [dropping, setDropping] = useState(false);
  const submittingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const editorRef = useRef<ComposerEditorControl | null>(null);
  /** The composer itself, whose shelf the keyboard steps back into from the words. */
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** The editable element: where focus goes back to. */
  const fieldRef = useRef<HTMLElement | null>(null);
  /** The same, known to a render: the editor takes the plain field's place once it is here. */
  const [shownField, setShownField] = useState<HTMLElement | null>(null);
  const microphoneRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const mic = microphoneRef.current;
    if (mic?.disabled && document.activeElement === mic) editorRef.current?.focus();
  }, [view.phase, view.blocked, disabled, readOnly]);
  const displayedText = preview?.text ?? draft;
  const adoptEdit = (value: string) => {
    latestDraft.current = value;
    setDraft(value);
    // Words typed over a dictation preview keep it: it is no longer something to undo.
    dictationBase.current = null;
    if (dictating) dictation?.release(owner);
    else if (view.notice) dictation?.dismissNotice();
  };
  // Dictation shows its words as they come, outside the undo history, with the
  // caret after them; the caret is the person's again until the words change.
  // Cancelling puts back exactly what was there.
  const latestPreview = useRef(preview);
  latestPreview.current = preview;
  const previewText = preview?.text ?? null;
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const shown = latestPreview.current;
    if (!editor) return;
    if (shown) {
      dictationBase.current ??= editor.readSnapshot();
      editor.preview({ ...dictationBase.current, text: shown.text, selection: shown.selection });
      return;
    }
    const base = dictationBase.current;
    dictationBase.current = null;
    if (base) editor.restore(base);
  }, [previewText]);
  const readSelection = (): DictationSelection =>
    editorRef.current?.readSnapshot().selection ?? {
      start: latestDraft.current.length,
      end: latestDraft.current.length,
    };
  const startDictation = () => {
    // A press reaches the button even while it is disabled.
    if (hostToCome || !dictation || dictation.getSnapshot().phase !== "idle") return;
    performance.mark("dictation-press");
    baseSelection.current = readSelection();
    editorRef.current?.focus();
    // Take the draft behind the edits already queued by this field. A later
    // completion is still this draft's even if the field has gone.
    const held = draftKey
      ? draftSave.current
          .then(async () => {
            const editId = await composerDrafts.reserveEdit(draftKey, editorEditId.current);
            if (editId !== null) editorEditId.current = editId;
            return editId;
          })
          .catch(() => null)
      : null;
    if (held) draftSave.current = held.then(() => undefined);
    onWrite?.();
    dictation.start({
      owner,
      read: () => ({ text: ownerDraft.text, selection: readSelection() }),
      commit: (text, selection, transcript) => {
        const before = ownerDraft.text;
        ownerDraft.text = text;
        const editing = () => mounted.current && currentOwner.current === owner;
        if (draftKey && held) {
          // A reopened draft may have changed while recognition finished. Only the
          // spoken words still belong at the end of that draft.
          const edit = (current: string) =>
            current === before ? text : joinDictationText([current, transcript]);
          // Send and leave both await the same durable edit. The live field
          // still applies the text itself so it has an undo step.
          draftSave.current = draftSave.current.then(async () => {
            const editId = await held;
            const saved =
              editId !== null &&
              (await composerDrafts
                .transaction((store) =>
                  editing()
                    ? store.update(
                        draftKey,
                        { text: edit(store.read(draftKey)?.text ?? "") },
                        editId,
                      )
                    : store.handBack(draftKey, { edit }, editId),
                )
                .catch(() => false));
            if (editing()) setDraftUnsaved(!saved);
          });
          if (editing()) editorFields.current.text = text;
        }
        if (!editing()) return;
        latestDraft.current = text;
        const editor = editorRef.current;
        const base = dictationBase.current;
        dictationBase.current = null;
        if (!editor) {
          setDraft(text);
          return;
        }
        // The words that were there, then one undoable step to the dictated text.
        if (base) editor.restore(base);
        editor.replace({ start: 0, end: base?.text.length ?? before.length }, text, {
          historyGroup: "dictation",
        });
        editor.setSelection(selection);
      },
    });
  };
  const cancelDictation = () => {
    editorRef.current?.focus();
    if (view.phase === "downloading") {
      dictation?.cancel(owner);
      return;
    }
    const selection = baseSelection.current;
    dictation?.cancel(owner);
    if (selection) {
      const base = dictationBase.current;
      dictationBase.current = null;
      if (base) editorRef.current?.restore({ ...base, selection });
      else editorRef.current?.setSelection(selection);
    }
  };
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const appliedRestore = useRef<ComposerRestore | null>(null);
  const blockedById = useId();
  // Sending, Stop and dictating come on by themselves once the Host answers; the words stay.
  const hostToCome = use(HostToComeContext);
  const sendBlocked = blocked ?? hostToCome;
  // While the main computer is asleep Stop can't reach it: it says so instead of failing.
  const away = useMainComputerAway(connection ?? null);
  const staged = useStagedAttachments(attachments);
  const restoreAttachments = staged.restore;
  const acceptsFiles = attachments !== null && !disabled && !readOnly && sendBlocked === null;

  const focusDraftEnd = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    const end = editor.readSnapshot().text.length;
    editor.setSelection({ start: end, end });
  }, []);
  useLayoutEffect(() => {
    if (focusAfterEdit && !hidden && !readOnly && document.activeElement === document.body)
      focusDraftEnd();
  }, [focusAfterEdit, focusDraftEnd, hidden, readOnly]);

  useEffect(() => {
    if (!restore || appliedRestore.current === restore) return;
    appliedRestore.current = restore;
    setDraft((current) =>
      restore.text ? (current.trim() ? `${restore.text}\n${current}` : restore.text) : current,
    );
    if (restore.places) context?.restore(restore.places);
    // Words, a quote or files handed in are the draft changing: the page it
    // follows freezes as it is.
    else if (restore.text || restore.quote || restore.attachments?.length) freezeContext();
    if (restore.attachments)
      restoreAttachments(
        restore.attachments.map((part) => ({
          mediaType: part.mediaType,
          name: part.name,
          part,
          sizeBytes: part.sizeBytes ?? 0,
        })),
      );
    // A restore that carries no quote is not a reason to drop the one already
    // standing above the field; only an explicit null takes it away.
    if (restore.quote !== undefined) setQuote(restore.quote);
    const frame = requestAnimationFrame(focusDraftEnd);
    return () => cancelAnimationFrame(frame);
  }, [context, focusDraftEnd, restore, restoreAttachments]);

  const uploadsPending = staged.items.some((item) => item.status !== "ready");
  const chips = context?.chips ?? [];
  // A place the draft picked up by itself does not make a message on its own.
  const explicitPlaces = chips.some((chip) => !chip.auto);
  // A place picked a moment ago is still being read; the message waits for it.
  const placesPending = context?.pending ?? false;
  const hasContent =
    displayedText.trim().length > 0 || dictating || staged.items.length > 0 || explicitPlaces;
  const canSend =
    !disabled &&
    !readOnly &&
    !submitting &&
    hasContent &&
    !uploadsPending &&
    !placesPending &&
    sendBlocked === null;

  const holding = hasContent || quote !== null || submitting;
  const reportHolding = useEffectEvent((value: boolean) => onHoldingChange?.(value));
  useEffect(() => {
    reportHolding(holding);
  }, [holding]);

  const receiveReturned = useRef((_returned: ReturnedToDraft) => {});
  receiveReturned.current = ({ edit, places, quote: returnedQuote, reason, files }) => {
    if (files) restoreAttachments(files);
    setDraft(edit);
    if (places?.length) context?.prepend(places);
    if (returnedQuote) setQuote(returnedQuote);
    if (reason) setError(reason);
  };
  useEffect(
    () =>
      draftKey
        ? composerDrafts.open(draftKey, (returned) => receiveReturned.current(returned))
        : undefined,
    [draftKey],
  );
  // A place the draft only picked up by itself is not worth keeping a draft for.
  const keepDraft = hasContent || quote !== null;
  const followingPlace = context?.following ?? true;
  useEffect(() => {
    if (!draftKey) return;
    const shown = keepDraft
      ? { quote, text: draft, ...(followingPlace || !context ? {} : { places: context.parts() }) }
      : { places: [], quote: null, text: "" };
    // A reopened editor may still show the old values when a late write
    // arrives from another view. Save only fields this editor changed.
    const before = editorFields.current;
    const target = keepDraft ? workspaceTarget : undefined;
    const change = {
      ...(!sameWorkspaceTarget(before.workspaceTarget, target) ? { workspaceTarget: target } : {}),
      ...(shown.text !== before.text ? { text: shown.text } : {}),
      ...(JSON.stringify(shown.quote) !== JSON.stringify(before.quote)
        ? { quote: shown.quote }
        : {}),
      ...(shown.places && JSON.stringify(shown.places) !== JSON.stringify(before.places ?? [])
        ? { places: shown.places }
        : {}),
    };
    editorFields.current = { ...before, ...shown, workspaceTarget: target, refusal: false };
    if (!before.refusal && Object.keys(change).length === 0) {
      if (!keepDraft && editorEditId.current !== undefined) {
        draftSave.current = draftSave.current.then(async () => {
          await composerDrafts
            .transaction((store) => {
              const current = store.read(draftKey);
              if (!store.changed(draftKey, current) && current === null)
                editorEditId.current = undefined;
            })
            .catch(() => {});
        });
      }
      return;
    }
    draftSave.current = draftSave.current.then(async () => {
      const kept = await composerDrafts
        .transaction((store) => {
          // Two windows can open the same edit, even before it has an ID.
          // Compare the words inside the transaction that would replace them.
          const current = store.read(draftKey);
          const held = current?.text ?? "";
          if (store.changed(draftKey, current) || (held !== before.text && held !== shown.text))
            return "changed" as const;
          if (!store.update(draftKey, change, editorEditId.current)) return false;
          editorEditId.current = store.read(draftKey)?.editId;
          return true;
        })
        .catch(() => false);
      if (mounted.current) setDraftUnsaved(kept === "changed" ? "changed" : !kept);
    });
  }, [chips, context, draft, draftKey, followingPlace, keepDraft, quote, workspaceTarget]);

  // A draft another window changed can be kept as a task of its own.
  // Read the files from this tray, never from the other window's revision.
  const savingApart = useRef(false);
  const visible = useRef(staged.items);
  visible.current = staged.items;
  const saveApart =
    onSaveApart && hasContent
      ? {
          label: "Save separately",
          disabled: uploadsPending || placesPending || submitting || dictating,
          run: () => {
            if (savingApart.current || submittingRef.current) return;
            const fields = editorFields.current;
            savingApart.current = true;
            const current = () =>
              mounted.current &&
              !submittingRef.current &&
              editorFields.current === fields &&
              latestDraft.current === draft &&
              visible.current === staged.items;
            void onSaveApart(
              {
                text: draft,
                quote,
                workspaceTarget,
                places: context?.parts(),
                files: staged.items.map(draftFile),
              },
              current,
            )
              .catch(() => false)
              .then((saved) => {
                savingApart.current = false;
                if (!saved && mounted.current)
                  setError("Couldn’t keep a separate draft. Your edits are still here.");
              });
          },
        }
      : null;

  const submit = async (
    scope: ClientScope | null,
    text: string,
    delivery: ComposerSubmission["delivery"],
  ) => {
    const body = text.trim();
    const carried = staged.items;
    if (readOnly || submittingRef.current) return;
    if (!body && carried.length === 0 && !explicitPlaces) return;
    // Not all of it is there yet, or a file the Home no longer holds goes up again: kept as it is.
    if (disabled || !canSend || staged.renew()) {
      context?.freeze();
      setPress({ kept: boxNow(body), delivery });
      return;
    }
    setPress(null);
    // Words never go on without the files meant to travel with them.
    const parts = carried.flatMap((item) => (item.part ? [item.part] : []));
    // A file too large to attach is in the task's folder: the words name it there.
    const mentions = carried.flatMap((item) => (item.mention ? [item.mention] : []));
    if (parts.length + mentions.length !== carried.length) return;
    const carriedQuote = quote;
    const places = context?.parts() ?? [];
    const submission: PendingSubmission = {
      ...(summarizeFirst ? { compaction: "compactFirst" as const } : {}),
      attachments: parts,
      body: [body, mentions.join("\n")].filter(Boolean).join("\n\n"),
      ...(places.length > 0 ? { places } : {}),
      idempotencyKey: mutationIdempotencyKey("message"),
      ...(carriedQuote ? { quotedMessageId: carriedQuote.messageId } : {}),
    };
    {
      submittingRef.current = true;
      setSubmitting(true);
      setError(null);
      setStaleDraft(false);
      let sourceEditId: string | undefined;
      try {
        await draftSave.current;
        const source = draftKey
          ? await composerDrafts.transaction((store) => store.durableDraft(draftKey))
          : null;
        if (
          draftKey &&
          (!source?.revision ||
            (editorEditId.current && editorEditId.current !== source.editId) ||
            !sameWorkspaceTarget(source.workspaceTarget, workspaceTarget) ||
            (workspaceTarget && workspaceTarget.scope !== clientScopeKey(scope)) ||
            source.text.trim() !== body ||
            source.quote?.messageId !== carriedQuote?.messageId ||
            (source.places?.length
              ? JSON.stringify(source.places) !== JSON.stringify(places)
              : explicitPlaces) ||
            !sameDraftFiles(source.files, carried.map(draftFile)))
        )
          throw changedTaskDraft();
        sourceEditId = source?.editId;
        const kept = await onSend(submission.body, {
          delivery,
          pick: source?.pick,
          scope,
          attachments: submission.attachments,
          places: submission.places ?? [],
          ...(submission.compaction ? { compaction: submission.compaction } : {}),
          idempotencyKey: submission.idempotencyKey,
          ...(source?.revision ? { draftRevision: source.revision } : {}),
          ...(submission.quotedMessageId ? { quotedMessageId: submission.quotedMessageId } : {}),
        });
        if (kept === false) return;
        const sameText = latestDraft.current.trim() === text.trim();
        if (draftKey && kept === undefined && sameText && source?.revision) {
          await composerDrafts.transaction((store) => {
            if (store.durableDraft(draftKey)?.revision === source.revision) store.clear(draftKey);
          });
        }
        const samePlaces = JSON.stringify(context?.parts() ?? []) === JSON.stringify(places);
        const before = editorFields.current;
        editorFields.current = {
          ...before,
          ...(sameText ? { text: "" } : {}),
          ...(before.quote === carriedQuote ? { quote: null } : {}),
          ...(samePlaces ? { places: undefined } : {}),
        };
        editorEditId.current = draftKey ? composerDrafts.read(draftKey)?.editId : undefined;
        setDraft((current) => (current.trim() === text.trim() ? "" : current));
        setQuote((current) => (current === carriedQuote ? null : current));
        staged.release(carried.map((item) => item.localId));
        if (samePlaces) context?.reset();
      } catch (error) {
        const issue = clientIssue(error, { operation: "action", label: "save this message" });
        const reason =
          failureWords(error) ??
          (issue && !isNotDone(error) ? presentClientIssue(issue).title : null);
        if (mounted.current) {
          setError(reason);
          setStaleDraft(
            issue?.code === "draft-changed" ||
              (error instanceof ActionNotDone &&
                "issue" in error.outcome &&
                error.outcome.issue?.code === "draft-changed"),
          );
        } else if (draftKey && reason && sourceEditId)
          void composerDrafts
            .handBack(draftKey, { edit: (current) => current, reason }, sourceEditId)
            .catch(() => {});
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
      return;
    }
  };

  const boxNow = (text: string): Box => ({
    text,
    quote,
    files: staged.items.map(({ localId }) => localId),
    places: chips.map(({ key, part }) => ({ key, part })),
  });
  /**
   * Send pressed before everything was there: exactly what stood in the box then goes, once, when
   * all of it is. If any of it fails or changes nothing goes, and `unsent` says why.
   */
  const [press, setPress] = useState<
    | { readonly kept: Box; readonly delivery: ComposerSubmission["delivery"] }
    | { readonly unsent: string }
    | null
  >(null);
  const settlePress = useEffectEvent(() => {
    if (!press) return;
    if ("unsent" in press) {
      if (!hasContent) setPress(null);
      return;
    }
    const { kept, delivery } = press;
    const unsent = !sameBox(kept, boxNow(displayedText.trim()))
      ? context?.error && chips.length < kept.places.length
        ? "Not sent: something attached couldn’t be added."
        : "Not sent: the message changed."
      : staged.items.some(({ status }) => status === "failed")
        ? "Not sent: a file didn’t upload."
        : readOnly || sendBlocked !== null || (disabled && !gettingReady)
          ? "Not sent: it couldn’t be sent just then."
          : null;
    if (unsent !== null) setPress({ unsent });
    else if (canSend && !dictating)
      void submit(connection?.getSnapshot().scope ?? null, kept.text, delivery);
  });
  useEffect(
    () => settlePress(),
    [
      canSend,
      chips,
      context?.error,
      dictating,
      disabled,
      displayedText,
      gettingReady,
      press,
      quote,
      readOnly,
      sendBlocked,
      staged.items,
    ],
  );

  const latestSubmit = useRef(submit);
  latestSubmit.current = submit;
  const finishAndSend = async (delivery: ComposerSubmission["delivery"] = "auto") => {
    if (waitingSend.current) return;
    const scope = connection?.getSnapshot().scope ?? null;
    waitingSend.current = true;
    try {
      if (!dictating) {
        // What the field holds now, including input the browser has not yet reported.
        const editor = editorRef.current;
        const typed = editor
          ? await editor.flushPendingInput(editor.readSnapshot().generation).catch(() => null)
          : null;
        if (typed?.composing) return;
        await latestSubmit.current(scope, typed?.text ?? latestDraft.current, delivery);
        return;
      }
      const finish = dictation ? await dictation.stop(owner) : { kind: "idle" as const };
      if (
        !mounted.current ||
        currentlyHidden.current ||
        currentOwner.current !== owner ||
        finish.kind === "failed" ||
        finish.kind === "aborted"
      )
        return;
      await latestSubmit.current(
        scope,
        finish.kind === "committed" ? finish.text : latestDraft.current,
        delivery,
      );
    } finally {
      waitingSend.current = false;
    }
  };

  const stop = useCallback(async () => {
    if (!onStop || stopping || disabled || readOnly || hostToCome !== null) return;
    setRequestingStop(true);
    try {
      await onStop();
    } finally {
      setRequestingStop(false);
    }
  }, [onStop, stopping, disabled, readOnly, hostToCome]);

  const resumable =
    onResume !== undefined &&
    !disabled &&
    !readOnly &&
    sendBlocked === null &&
    !running &&
    !settingsRequired &&
    !hasContent &&
    quote === null &&
    !submitting;
  const showStop = running && onStop !== undefined;
  const delayResume =
    useResumeDelay(showStop || stopping ? "stop" : resumable ? "resume" : undefined) || stopping;
  const resume = useCallback(async () => {
    if (!onResume || resuming || disabled || readOnly) return;
    setResuming(true);
    try {
      await onResume();
    } finally {
      if (mounted.current) setResuming(false);
    }
  }, [onResume, resuming, disabled, readOnly]);

  const allPlaces = context?.places ?? noPlaces;
  const picker = useReferencePicker({
    commands,
    editor: editorRef,
    field: fieldRef,
    files,
    hostClient: placeContext?.hostClient ?? null,
    links: references,
    places: placeContext ? (query) => pickablePlaces(allPlaces, query) : null,
    onPick: (row) => {
      context?.freeze();
      if (row.kind === "place") pickPlace(row.place);
    },
  });

  const pickPlace = (place: PlaceItem) => {
    if (!context) return;
    void context.add(place);
    editorRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if (picker.keyDown(event)) return true;
    // Backspace in an empty field steps back onto the last thing the message carries.
    if (
      event.key === "Backspace" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !dictating &&
      editorRef.current?.readSnapshot().text === "" &&
      focusLastPiece(rootRef.current)
    )
      return true;
    if (event.key === "Enter" && !event.shiftKey) {
      if (resumable && !dictating && editorRef.current?.readSnapshot().text.trim() === "") {
        // Stop gives focus back to the field. A held Enter can follow it there.
        if (!delayResume && !event.repeat) void resume();
      } else void finishAndSend(canQueue && (event.metaKey || event.ctrlKey) ? "queue" : "auto");
      return true;
    }
    if (
      event.key === "ArrowUp" &&
      !(event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) &&
      !dictating &&
      latestDraft.current === "" &&
      editorRef.current
    ) {
      const last = lastMessage?.();
      if (!last) return false;
      editorRef.current.replace({ start: 0, end: 0 }, last);
      editorRef.current.setSelection({ start: last.length, end: last.length });
      return true;
    }
    if (event.key === "Escape" && dictating) {
      event.stopPropagation();
      void dictation?.stop(owner);
      return true;
    }
    if (event.key === "Escape" && press && "kept" in press) {
      setPress(null);
      return true;
    }
    if (event.key === "Escape" && onEscape) {
      onEscape();
      return true;
    }
    // With nothing else open to close, Escape stops the reply.
    if (event.key === "Escape" && running && onStop) {
      void stop();
      return true;
    }
    return false;
  };

  const handlePaste = (event: ClipboardEvent): boolean => {
    if (attachments === null) return false;
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length === 0) return false;
    // A copied file also puts its name on the clipboard as text; the file is
    // what was meant.
    if (acceptsFiles) {
      context?.freeze();
      staged.add(files);
    }
    return true;
  };

  const handleChange = (text: string, change: ComposerChange) => {
    if (change === "api") {
      latestDraft.current = text;
      setDraft(text);
      return;
    }
    adoptEdit(text);
    onWrite?.();
    context?.freeze();
  };

  const carriesFiles = (event: DragEvent<HTMLDivElement>) =>
    attachments !== null && event.dataTransfer.types.includes("Files");

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event)) return;
    // Claimed even when the composer cannot take them, so a missed drop never
    // navigates away from the draft to open the file.
    event.preventDefault();
    event.dataTransfer.dropEffect = acceptsFiles ? "copy" : "none";
    if (acceptsFiles) setDropping(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
      return;
    setDropping(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    setDropping(false);
    if (acceptsFiles) {
      context?.freeze();
      staged.add([...event.dataTransfer.files]);
    }
  };

  const shelf = useComposerShelf({
    chips,
    dropping,
    items: staged.items,
    notice: staged.notice,
    quote,
    sending,
  });
  const focusField = useCallback(() => editorRef.current?.focus(), []);
  const removePlace = useCallback((key: string) => context?.remove(key), [context]);
  const { remove: removeAttachment, retry: retryAttachment } = staged;
  const retryAttachments = useCallback(
    (localIds: readonly string[]) => {
      for (const localId of localIds) retryAttachment(localId);
    },
    [retryAttachment],
  );

  const hasText = displayedText.length > 0;
  const fittedPlaceholder = useFittedPlaceholder(
    fieldRef,
    recipient,
    contextThing(chips),
    placeholder,
    hasText,
    shownField,
  );

  // Sent while a turn runs, a message reaches the agent where it is; its menu can make it wait.
  const canQueue = running && variant === "work" && hasContent;
  // While a turn runs the slot belongs to Stop; the send arrow comes back the
  // moment there is something to send, so a reader is never left without
  // either control.
  // Until an AI is chosen, choosing one is the composer's primary action; the
  // draft can still be written meanwhile.
  const showResume = resumable && !showStop;
  const showSend = !settingsRequired && !showResume && (!showStop || hasContent);
  const blockedBy =
    sendBlocked ??
    (staged.items.some((item) => item.status === "failed")
      ? "Remove or retry the attachments that could not be uploaded"
      : staged.items.some((item) => item.status === "waiting")
        ? filesWaitLine
        : uploadsPending || placesPending
          ? "Waiting for attachments to finish uploading"
          : null);

  const attachable = !disabled && !readOnly;
  const attachmentControl =
    attachments !== null || placeContext !== null ? (
      <>
        <button
          aria-expanded={placeContext ? attachOpen : undefined}
          aria-haspopup={placeContext ? "menu" : undefined}
          aria-label={placeContext ? "Attach" : "Attach files"}
          className="composer__attach"
          disabled={placeContext ? !attachable : !acceptsFiles}
          onClick={() => {
            if (placeContext) setAttachOpen((open) => !open);
            else fileInputRef.current?.click();
          }}
          ref={attachRef}
          title={placeContext ? "Attach a tab or files" : "Attach files"}
          type="button"
        >
          <Icon name="plus" />
        </button>
        {attachOpen && placeContext && attachRef.current ? (
          <AttachMenu
            anchor={attachRef.current}
            hostClient={placeContext.hostClient}
            onClose={() => setAttachOpen(false)}
            onFiles={acceptsFiles ? () => fileInputRef.current?.click() : null}
            onPick={pickPlace}
            places={allPlaces}
          />
        ) : null}
        <input
          aria-hidden
          hidden
          multiple
          onChange={(event) => {
            context?.freeze();
            staged.add([...(event.target.files ?? [])]);
            // Choosing the same file again is a second attachment, not no change.
            event.target.value = "";
          }}
          ref={fileInputRef}
          tabIndex={-1}
          type="file"
        />
      </>
    ) : null;

  // While voice holds the microphone, dictation steps aside.
  const microphone =
    view.visible && !onCall ? (
      <button
        ref={microphoneRef}
        className="composer__attach"
        type="button"
        aria-label={dictationStartLabel(view.languageName ?? "")}
        title={dictationLabels.dictate}
        disabled={
          disabled || readOnly || view.blocked || view.phase !== "idle" || hostToCome !== null
        }
        // The press is the start: the bar shows on pointer-down, not on release.
        onPointerDown={(event) => {
          if (event.button === 0) {
            event.preventDefault();
            startDictation();
          }
        }}
        onClick={(event) => {
          if (event.detail === 0) startDictation();
        }}
      >
        <Icon name="microphone" />
      </button>
    ) : null;
  const picks = placeContext !== null || references !== null || Boolean(files || commands?.length);
  const foldText = useMemo(() => {
    if (variant !== "conversation") return undefined;
    const shown = shownText(displayedText);
    if (!shown) return placeholderFloor(recipient, placeholder);
    // Any newline asks FoldToFit for the whole line. Keep that hint stable
    // while typing, but preserve every single line so it can fit again.
    return shown.includes("\n") ? "\n" : shown;
  }, [displayedText, placeholder, recipient, variant]);
  const fieldAttributes = useMemo(
    () => ({
      "aria-label": "Message",
      "aria-activedescendant": picker.activeId,
      "aria-autocomplete": picks ? "list" : undefined,
      "aria-controls": picker.expanded ? "composer-mention-list" : undefined,
      "aria-expanded": picks ? String(picker.expanded) : undefined,
      "data-composer-input": "",
      "data-fold": variant === "conversation" ? String(composerFold.field) : undefined,
      // Beside its controls, the field needs room for what it shows on one
      // line: its plain placeholder, or the words being written. Without that
      // room it moves above the controls rather than be squeezed. The "about
      // this page" form shows only where it fits; the attached page says the same.
      "data-fold-text": foldText,
    }),
    [foldText, picker.activeId, picker.expanded, picks, variant],
  );
  const handleFieldRef = useCallback(
    (element: HTMLElement | null) => {
      fieldRef.current = element;
      if (inputRef) inputRef.current = element;
      if (element) setShownField(element);
    },
    [inputRef],
  );
  const field = (
    <ComposerField
      autoFocus={autoFocus === true}
      className="composer__input"
      fieldAttributes={fieldAttributes}
      fieldRef={handleFieldRef}
      onBlur={picker.close}
      onChange={handleChange}
      onClick={disabled || readOnly ? undefined : onWrite}
      onCompositionStart={() =>
        adoptEdit(editorRef.current?.readSnapshot().text ?? latestDraft.current)
      }
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      onSelectionChange={picker.read}
      placeholder={fittedPlaceholder}
      readOnly={readOnly}
      ref={editorRef}
      value={draft}
    />
  );
  // One toolbar on every composer: Attach, the AI's settings (or dictation's
  // live bar in their place), then the microphone, Stop and Send at the end.
  const footer = (
    <>
      {view.phase !== "idle" && dictation ? (
        <DictationLive
          controller={dictation}
          view={view}
          onCancel={cancelDictation}
          onStop={() => void dictation.stop(owner)}
          returnFocusTo={fieldRef}
        />
      ) : (
        <>
          {attachmentControl}
          <FoldRow className="composer__settings">{footerExtras}</FoldRow>
        </>
      )}
      {/* Voice and dictation share the microphone: each steps aside for the other. */}
      {view.phase === "idle" ? voice : null}
      {view.phase === "idle" ? microphone : null}
      {showStop ? (
        <StopButton
          disabled={stopping || disabled || readOnly || away !== null || hostToCome !== null}
          label={stopLabel}
          reason={hostToCome ?? (away ? `${away.title}. ${away.detail}` : null)}
          onStop={() => void stop()}
          returnFocusTo={fieldRef}
        />
      ) : null}
      {showResume ? (
        <button
          aria-label="Resume"
          className="composer__send composer__resume"
          disabled={delayResume || resuming || disabled || readOnly}
          onClick={(event) => {
            if (event.detail <= 1) void resume();
          }}
          title="Resume"
          type="button"
        >
          <Icon name="play" />
        </button>
      ) : null}
      {showSend ? (
        <button
          aria-label={summarizeFirst ? "Summarize and send" : sendLabel}
          aria-describedby={blockedBy ? blockedById : undefined}
          className="composer__send"
          disabled={!canSend}
          onClick={(event) =>
            void finishAndSend(canQueue && (event.metaKey || event.ctrlKey) ? "queue" : "auto")
          }
          title={
            blockedBy ??
            (summarizeFirst
              ? "Summarize and send"
              : canQueue
                ? `${sendLabel} (⌘↵ queues it)`
                : sendLabel)
          }
          type="button"
        >
          <Icon name="send" />
        </button>
      ) : null}
      {showSend && canQueue ? (
        <SendChoice
          disabled={!canSend}
          onChoose={(delivery) => void finishAndSend(delivery)}
          returnFocusTo={fieldRef}
        />
      ) : null}
      {blockedBy ? (
        <span className="visually-hidden" id={blockedById}>
          {blockedBy}
        </span>
      ) : null}
    </>
  );

  return (
    <div
      ref={rootRef}
      className={[
        "composer",
        variant === "conversation" ? "composer--conversation" : "",
        dropping ? "composer--dropping" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || picker.open) return;
        if (event.key === "Escape" && dictating) {
          event.preventDefault();
          event.stopPropagation();
          editorRef.current?.focus();
          void dictation?.stop(owner);
        }
      }}
      onDragEnter={handleDragOver}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {dictation ? (
        <DictationStatus
          controller={dictation}
          snapshot={speech}
          owner={owner}
          returnFocusTo={fieldRef}
        />
      ) : null}
      {sendBlocked !== null && !settingsRequired ? (
        <ComposerNotice about="blocked" title={sendBlocked} />
      ) : press ? (
        <ComposerNotice
          about="blocked"
          title={"unsent" in press ? press.unsent : "Sends as soon as it can."}
        />
      ) : null}
      <ComposerShelf
        disabled={disabled || readOnly}
        hostClient={placeContext?.hostClient ?? null}
        onDismissNotice={staged.dismissNotice}
        onLeave={focusField}
        onRemoveFile={removeAttachment}
        onRemovePlace={removePlace}
        onRemoveReply={() => {
          setQuote(null);
          editorRef.current?.focus();
        }}
        onRetry={retryAttachments}
        shelf={shelf}
      />
      {draftUnsaved ? (
        <ComposerNotice
          about="unsaved"
          action={draftUnsaved === "changed" ? saveApart : null}
          detail={
            draftUnsaved === "changed"
              ? saveApart
                ? "The saved draft changed. Keep these edits as a new task draft."
                : "The saved draft changed. Copy your edits before leaving."
              : "It stays here until this window closes."
          }
          title="This draft is not being saved."
          tone="waiting"
        />
      ) : null}
      {error ? (
        <ComposerNotice
          about="failed"
          action={
            staleDraft && draftUnsaved !== "changed"
              ? (saveApart ??
                (onReloadDraft ? { label: "Discard edits and reload", run: onReloadDraft } : null))
              : null
          }
          title={error}
          tone="failed"
        />
      ) : null}
      {context?.error ? (
        <ComposerNotice about="context" title={context.error} tone="failed" />
      ) : null}
      {variant === "conversation" ? (
        // Chat's field sits between Attach and the controls while what it
        // shows fits there whole; otherwise it is the first thing the line
        // gives up, and takes the whole width above the controls.
        <FoldToFit className="composer__entry">
          {picker.list}
          {field}
          <div className="composer__footer">{footer}</div>
        </FoldToFit>
      ) : (
        <div className="composer__entry">
          {picker.list}
          {field}
          <FoldToFit className="composer__footer">{footer}</FoldToFit>
        </div>
      )}
    </div>
  );
}

/** The menu beside Send while the agent works: reach it now, or wait for its reply to end. */
function SendChoice({
  disabled,
  onChoose,
  returnFocusTo,
}: {
  readonly disabled: boolean;
  readonly onChoose: (delivery: ComposerSubmission["delivery"]) => void;
  readonly returnFocusTo: { readonly current: HTMLElement | null };
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="More ways to send"
        className="composer__send-more"
        disabled={disabled}
        onClick={() => setOpen(!open)}
        ref={ref}
        title="More ways to send"
        type="button"
      >
        <Icon name="chevron-down" />
      </button>
      {open && ref.current ? (
        <Popover
          align="end"
          anchor={ref.current}
          label="More ways to send"
          onClose={() => setOpen(false)}
          role="menu"
        >
          {sendChoices.map(({ delivery, detail, keys, label }) => (
            <button
              className="picker__row"
              key={delivery}
              onClick={() => {
                setOpen(false);
                returnFocusTo.current?.focus();
                onChoose(delivery);
              }}
              role="menuitem"
              type="button"
            >
              <span className="picker__label-stack">
                <span className="picker__label">{label}</span>
                <span className="picker__detail">{detail}</span>
              </span>
              <kbd className="kbd">{keys}</kbd>
            </button>
          ))}
        </Popover>
      ) : null}
    </>
  );
}

/**
 * Stop, which leaves once the run it stops has ended: focus that was on it
 * goes back to the words, never to the page body.
 */
function StopButton({
  disabled,
  label,
  onStop,
  reason,
  returnFocusTo,
}: {
  readonly disabled: boolean;
  readonly label: string;
  /** Why Stop can't be pressed now: the main computer asleep. */
  readonly reason: string | null;
  readonly onStop: () => void;
  readonly returnFocusTo: { readonly current: HTMLElement | null };
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const fallback = useRef(() => returnFocusTo.current);
  useFocusRescue(ref, fallback);
  return (
    <button
      aria-label={label}
      className="composer__stop"
      disabled={disabled}
      onClick={(event) => {
        // Stop takes Send's place as the box empties: the second click of a double click on Send.
        if (event.detail < 2) onStop();
      }}
      ref={ref}
      title={reason ?? "Stop"}
      type="button"
    >
      <Icon name="stop" />
    </button>
  );
}

/** What a message is made of, as it stands in the composer. */
interface Box {
  readonly text: string;
  readonly quote: ComposerQuote | null;
  readonly files: readonly string[];
  readonly places: readonly Pick<ContextChip, "key" | "part">[];
}

/** Whether the box still holds what it held; a place being read then may have been read since. */
function sameBox(before: Box, now: Box): boolean {
  return (
    before.text === now.text &&
    before.quote === now.quote &&
    before.files.length === now.files.length &&
    before.files.every((file, index) => file === now.files[index]) &&
    before.places.length === now.places.length &&
    before.places.every(({ key, part }, index) => {
      const place = now.places[index]!;
      return key === place.key && (part === null || part === place.part);
    })
  );
}

/** The words as the field shows them, each reference as its label: what the line must fit. */
function shownText(text: string): string {
  if (!text.includes("](")) return text;
  let shown = "";
  let at = 0;
  for (const token of collectComposerTokens(text, { commitTrailing: true })) {
    shown += `${text.slice(at, token.start)}${token.label}  `;
    at = token.end;
  }
  return shown + text.slice(at);
}

/** What the draft's first place is, for the field to ask about. */
function contextThing(chips: readonly ContextChip[]): "app" | "page" | "phone" | null {
  const first = chips[0];
  if (!first) return null;
  const kind = first.part?.type ?? null;
  if (kind === "computer-app" || (kind === null && first.icon.kind === "app")) return "app";
  if (kind === "phone" || (kind === null && first.icon.kind === "phone")) return "phone";
  return "page";
}

/**
 * A recipient's name keeps this many characters in the field's room, as a
 * model's name does in the execution control: "Opensteer" whole, a long task
 * title its opening words.
 */
const recipientNameFloor = 9;

/** The placeholder the field keeps room for beside a conversation's controls. */
function placeholderFloor(recipient: ComposerRecipient | null, placeholder: string): string {
  if (!recipient) return placeholder;
  const letters = [...recipient.name];
  return `${recipient.lead} ${letters.slice(0, recipientNameFloor).join("").trimEnd()}…`;
}

function readFieldRoom(
  field: HTMLElement,
): { readonly font: string; readonly width: number } | null {
  // A field that is not laid out (hidden, or a test DOM) has no room to
  // measure, which is not the same as having none.
  if (field.getClientRects().length === 0) return null;
  const style = getComputedStyle(field);
  const font = canvasFont(style);
  const width = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  return { font, width };
}

function fitPlaceholder(
  room: { readonly font: string; readonly width: number } | null,
  lead: string | null,
  name: string | null,
  thing: "app" | "page" | "phone" | null,
  fallback: string,
): string {
  const fits = (text: string) => {
    if (!room) return true;
    const width = textWidth(room.font, text);
    return width === null || width <= room.width;
  };
  const about = lead !== null && thing ? `${lead} ${name} about this ${thing}…` : null;
  const plain = lead !== null ? `${lead} ${name}…` : fallback;
  if (about && fits(about)) return about;
  if (fits(plain)) return plain;
  // The name, or the words themselves, give way a character at a time
  // behind one ellipsis; a recipient's lead stays whole.
  const prefix = lead !== null ? `${lead} ` : "";
  const letters = [...(name ?? fallback.replace(/…$/u, ""))];
  const shortened = (count: number) => `${(prefix + letters.slice(0, count).join("")).trimEnd()}…`;
  let low = lead !== null ? 0 : 1;
  let high = letters.length - 1;
  let best: number | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(shortened(middle))) {
      best = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return best === null ? "" : shortened(best);
}

/**
 * The placeholder, measured against the field so it never wraps or clips: a
 * recipient's "about this page" form only when it fits whole, else the plain
 * form, else the name shortened until "Reply to Friday din…" fits, down to the
 * lead alone ("Ask…"). Without a recipient, the given words, shortened the
 * same way. With no room for even that, no placeholder at all.
 */
function useFittedPlaceholder(
  fieldRef: { readonly current: HTMLElement | null },
  recipient: ComposerRecipient | null,
  thing: "app" | "page" | "phone" | null,
  fallback: string,
  hasText: boolean,
  shownField: HTMLElement | null,
): string {
  const lead = recipient?.lead ?? null;
  const name = recipient?.name ?? null;
  const inputs = useRef({ fallback, hasText, lead, name, thing });
  inputs.current = { fallback, hasText, lead, name, thing };
  const roomRef = useRef<{ readonly font: string; readonly width: number } | null>(null);
  const [fitted, setFitted] = useState(() => ({
    fallback,
    lead,
    name,
    thing,
    value: fitPlaceholder(null, lead, name, thing, fallback),
  }));
  useLayoutEffect(() => {
    if (hasText) return;
    const field = fieldRef.current;
    if (!field) return;
    const measure = () => {
      const { fallback: fb, hasText: filled, lead: l, name: n, thing: t } = inputs.current;
      if (filled) return;
      const room = readFieldRoom(field);
      roomRef.current = room;
      const value = fitPlaceholder(room, l, n, t, fb);
      setFitted((current) =>
        current.value === value &&
        current.fallback === fb &&
        current.lead === l &&
        current.name === n &&
        current.thing === t
          ? current
          : { fallback: fb, lead: l, name: n, thing: t, value },
      );
    };
    measure();
    // A web font keeps the font's name but not its widths: the text has to
    // be measured again once it arrives.
    const fonts = "fonts" in document ? document.fonts : null;
    fonts?.addEventListener("loadingdone", measure);
    const stopResize =
      typeof ResizeObserver === "undefined" ? null : observeResize([field], measure);
    return () => {
      fonts?.removeEventListener("loadingdone", measure);
      stopResize?.();
    };
  }, [fallback, fieldRef, hasText, lead, name, shownField, thing]);
  if (
    fitted.fallback === fallback &&
    fitted.lead === lead &&
    fitted.name === name &&
    fitted.thing === thing
  ) {
    return fitted.value;
  }
  return fitPlaceholder(roomRef.current, lead, name, thing, fallback);
}
