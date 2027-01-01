import {
  chooseQuestionOption,
  isQuestionOptionChosen,
  questionDraft,
  questionHasAnswer,
  questionTakesFiles,
  questionTakesTyping,
  agentQuestionShare,
  requestAgentId,
  typeQuestionAnswer,
  withQuestionDraft,
  type RequestView,
} from "@opensteer/client/host";
import type { Request, RequestFormField } from "@opensteer/core";
import { useConnectedAgents } from "@opensteer/client/react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { Link } from "react-router";
import { useShell } from "./app-shell.js";
import { SentenceText } from "../ui/address-text.js";
import { Icon } from "./icon.js";
import { useAnswerFiles, type AnswerFiles } from "./answer-files.js";
import { ComposerShelf } from "./composer-shelf/composer-shelf.js";
import { useComposerShelf } from "./composer-shelf/use-composer-shelf.js";
import {
  advanceQuestion,
  answerStep,
  dismissQuestion,
  updateQuestionSession,
  useAnswersInComposer,
  useQuestionDraft,
  useQuestionSession,
  useQuestionSessionKey,
} from "./question-session.js";
import { useWebAnswer } from "./answer-place.js";
import { InlineFailure } from "./notice.js";

/** What engines title a question with no words of its own; its prompt says it all. */
export const untitledQuestion = "More information needed";

function fieldsOf(request: Request): readonly RequestFormField[] {
  return request.presentation.kind === "form" ? request.presentation.fields : [];
}

/**
 * A question an agent asked, in its card: which of several it is, its words,
 * and its options. What the person types goes in the composer below when there
 * is one; where the card stands alone, as on a call, it brings its own field.
 */
export function QuestionBody({
  composer,
  disabled,
  request,
  scope,
  title,
}: {
  /** A composer below this card takes the typed answer. */
  readonly composer: boolean;
  readonly disabled: boolean;
  readonly request: RequestView;
  /** The view whose composer this card sits above (`RequestStack`'s `scope`). */
  readonly scope: string;
  /** The heading the card already shows, so a prompt saying the same isn't repeated. */
  readonly title: string;
}) {
  const { hostClient } = useShell();
  const sessionKey = useQuestionSessionKey(request);
  const session = useQuestionDraft(request, sessionKey);
  const delay = useWebAnswer(request, String(session.index));
  const inComposer = useAnswersInComposer(scope, sessionKey);
  const files = useAnswerFiles(request);
  // A connected agent's own question may be about something it was not given: its page is one
  // step away. Only such a question reads the connected agents.
  const asksAsAgent = request.kind === "person.question" && requestAgentId(request) !== null;
  const agents = useConnectedAgents(asksAsAgent ? hostClient : null);
  const share = asksAsAgent ? agentQuestionShare(request, agents.connections) : null;
  const fields = fieldsOf(request);
  const index = Math.min(session.index, fields.length - 1);
  const field = fields[index];
  if (!field) return null;
  const draft = questionDraft(session.drafts, field.id);
  const busy = disabled || session.sending;
  const choose = (value: string) => {
    const reviewed = delay.read();
    if (busy || !reviewed) return;
    const drafts = withQuestionDraft(
      session.drafts,
      field.id,
      chooseQuestionOption(field, draft, value),
    );
    if (field.multiSelect) updateQuestionSession(sessionKey, { drafts });
    else advanceQuestion(hostClient, reviewed, sessionKey, drafts, index, files);
  };
  const choices = field.choices ?? [];
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rows = [...event.currentTarget.querySelectorAll("button")];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const current = rows.findIndex((row) => row === document.activeElement);
      rows[(current + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
      return;
    }
    const digit = Number.parseInt(event.key, 10);
    const choice = choices[digit - 1];
    if (!event.repeat && choice && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      choose(choice.value);
    }
  };
  const prompt = field.prompt.trim();
  const optional = field.required === false;
  // Where the composer isn't this question's answer, the card gives it: its
  // own field when nothing else on screen takes words, and Next, Skip or Answer
  // whenever a tap alone can't finish or skip the question.
  const ownField = !composer && questionTakesTyping(field);
  const ownButton = (!composer || !inComposer) && !ownField && (field.multiSelect || optional);
  const switchable = composer && !inComposer && questionTakesTyping(field);
  return (
    <div className="question">
      {fields.length > 1 ? (
        <div className="question__step">
          <span aria-live="polite">
            Question {index + 1} of {fields.length}
            {optional ? " · Optional" : ""}
          </span>
          <span className="question__step-nav">
            <button
              aria-label="Previous question"
              className="icon-btn icon-btn--small"
              disabled={index === 0}
              onClick={() => updateQuestionSession(sessionKey, { index: index - 1 })}
              type="button"
            >
              <Icon name="chevron-left" />
            </button>
            <button
              aria-label="Next question"
              className="icon-btn icon-btn--small"
              disabled={index === fields.length - 1}
              onClick={() => updateQuestionSession(sessionKey, { index: index + 1 })}
              type="button"
            >
              <Icon name="chevron-right" />
            </button>
          </span>
        </div>
      ) : optional ? (
        <div className="question__step">
          <span>Optional</span>
        </div>
      ) : null}
      {prompt !== "" && prompt !== title ? <p className="question__prompt">{prompt}</p> : null}
      {choices.length > 0 ? (
        <div
          aria-label={prompt || title}
          className="action-rows"
          onKeyDown={handleKeyDown}
          {...delay.bind}
          role={field.multiSelect ? "group" : "radiogroup"}
        >
          {choices.map((choice, position) => {
            const chosen = isQuestionOptionChosen(draft, choice.value);
            return (
              <button
                aria-checked={chosen}
                aria-disabled={!delay.armed || busy}
                className={`action-row question__option${chosen ? " action-row--selected" : ""}`}
                disabled={busy}
                key={choice.value}
                onClick={() => choose(choice.value)}
                role={field.multiSelect ? "checkbox" : "radio"}
                type="button"
              >
                <span
                  aria-hidden
                  className={`question__mark${field.multiSelect ? " question__mark--many" : ""}`}
                >
                  {chosen ? <Icon name="check" /> : position + 1}
                </span>
                <span className="action-row__text">
                  <span className="action-row__label">{choice.label}</span>
                  {choice.description ? (
                    <span className="action-row__desc">{choice.description}</span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      {ownField ? <AnswerField composer={false} disabled={disabled} request={request} /> : null}
      <InlineFailure>{session.failure}</InlineFailure>
      {switchable || ownButton || request.kind === "person.question" ? (
        <div {...delay.bind} className="question__actions">
          {switchable ? (
            <button
              className="question__link"
              disabled={busy}
              onClick={() => updateQuestionSession(sessionKey, { typing: true })}
              title="Your message draft stays saved"
              type="button"
            >
              Type an answer
            </button>
          ) : null}
          {share ? (
            <Link
              className="question__link"
              to={`/settings/external-agents/${encodeURIComponent(share.connectionId)}`}
            >
              <SentenceText parts={share.labelParts} />
            </Link>
          ) : null}
          <span className="question__actions-space" />
          {request.kind === "person.question" ? (
            <button
              className="btn btn--ghost btn--small"
              disabled={busy}
              onClick={() => {
                const reviewed = delay.read();
                if (reviewed) void dismissQuestion(hostClient, reviewed, sessionKey, files);
              }}
              type="button"
            >
              Dismiss
            </button>
          ) : null}
          {ownButton ? (
            <AnswerButton disabled={disabled} read={delay.read} request={request} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Next, Skip, or Answer once every question has one: the control that moves a question on. */
function AnswerButton({
  bind,
  disabled,
  read,
  request,
}: {
  bind?: ReturnType<typeof useWebAnswer>["bind"];
  disabled: boolean;
  read: ReturnType<typeof useWebAnswer>["read"];
  request: RequestView;
}) {
  const { hostClient } = useShell();
  const sessionKey = useQuestionSessionKey(request);
  const session = useQuestionSession(sessionKey);
  const fields = fieldsOf(request);
  const index = Math.min(session.index, fields.length - 1);
  const field = fields[index];
  const files = useAnswerFiles(request);
  const step = answerStep(request, session.drafts, index, files);
  const hasAnswer =
    field !== undefined &&
    questionHasAnswer(field, questionDraft(files.attach(session.drafts), field.id));
  const label = session.sending
    ? "Sending…"
    : step.kind !== "blocked" && !hasAnswer
      ? "Skip"
      : step.kind === "next"
        ? "Next"
        : "Answer";
  return (
    <button
      {...bind}
      className="composer__answer"
      disabled={disabled || session.sending || step.kind === "blocked"}
      onClick={() => {
        const reviewed = read();
        if (reviewed)
          advanceQuestion(hostClient, reviewed, sessionKey, session.drafts, index, files);
      }}
      type="button"
    >
      {label}
    </button>
  );
}

/**
 * The words typed as an answer, the photos and files attached to it where the
 * question takes them, and the control that gives it. In the composer it takes
 * the message box's place, with Stop while a Run works and nothing is given;
 * in a card it is a plain field under the options.
 */
export function AnswerField({
  composer,
  disabled,
  onEscape,
  onStop,
  request,
  running = false,
  stopLabel = "Stop",
  stopping = false,
}: {
  readonly composer: boolean;
  readonly disabled: boolean;
  readonly onEscape?: (() => void) | undefined;
  readonly onStop?: (() => Promise<void>) | undefined;
  readonly request: RequestView;
  readonly running?: boolean;
  readonly stopLabel?: string;
  readonly stopping?: boolean;
}) {
  const { hostClient } = useShell();
  const sessionKey = useQuestionSessionKey(request);
  const session = useQuestionSession(sessionKey);
  const files = useAnswerFiles(request);
  const delay = useWebAnswer(request, String(session.index));
  const { read } = delay;
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dropping, setDropping] = useState(false);
  const fields = fieldsOf(request);
  const index = Math.min(session.index, fields.length - 1);
  const field = fields[index];
  useEffect(() => {
    // Taking the message box's place keeps the caret in it, never on the page.
    if (composer && (document.activeElement === null || document.activeElement === document.body))
      fieldRef.current?.focus();
  }, [composer, request.id, index]);
  const attached = field ? files.of(field.id) : noFiles;
  const shelf = useComposerShelf({
    chips: noChips,
    dropping,
    items: attached,
    notice: files.staged.notice,
    quote: null,
    sending: noneSending,
  });
  const focusField = useCallback(() => fieldRef.current?.focus(), []);
  const { remove, retry } = files.staged;
  const retryFiles = useCallback(
    (localIds: readonly string[]) => {
      for (const localId of localIds) retry(localId);
    },
    [retry],
  );
  if (!field) return null;
  const draft = questionDraft(session.drafts, field.id);
  const types = questionTakesTyping(field);
  const busy = disabled || session.sending;
  const takesFiles = questionTakesFiles(field) && !busy;
  const step = answerStep(request, session.drafts, index, files);
  const blank = draft.typed.trim() === "" && attached.length === 0;
  const hasAnswer = questionHasAnswer(field, questionDraft(files.attach(session.drafts), field.id));
  const submit = () => {
    const reviewed = read();
    if (!reviewed || busy || step.kind === "blocked") return;
    advanceQuestion(hostClient, reviewed, sessionKey, session.drafts, index, files);
  };
  const add = (chosen: readonly File[]) => {
    if (chosen.length > 0) files.staged.add(chosen, field.id);
  };
  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    // A copied file also puts its name on the clipboard as text; the file is what was meant.
    event.preventDefault();
    if (takesFiles) add(pasted);
  };
  const carriesFiles = (event: DragEvent<HTMLDivElement>) =>
    event.dataTransfer.types.includes("Files");
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!carriesFiles(event)) return;
    // Claimed even when the answer cannot take them, so a missed drop never navigates away.
    event.preventDefault();
    event.dataTransfer.dropEffect = takesFiles ? "copy" : "none";
    if (takesFiles) setDropping(true);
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
    if (takesFiles) add([...event.dataTransfer.files]);
  };
  const placeholder = !types
    ? "Choose an answer above"
    : questionTakesFiles(field)
      ? field.choices === undefined
        ? "Type or attach your answer…"
        : "Type or attach your own answer…"
      : field.choices === undefined
        ? "Type your answer…"
        : "Type your own answer…";
  const showStop = composer && running && onStop !== undefined && blank && !hasAnswer;
  const className = composer ? "composer composer--answer" : "question__field";
  return (
    <div
      className={dropping ? `${className} composer--dropping` : className}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {questionTakesFiles(field) ? (
        <ComposerShelf
          disabled={busy}
          hostClient={null}
          onDismissNotice={files.staged.dismissNotice}
          onLeave={focusField}
          onRemoveFile={remove}
          onRemovePlace={ignorePlace}
          onRemoveReply={focusField}
          onRetry={retryFiles}
          shelf={shelf}
        />
      ) : null}
      <div className="composer__entry">
        <textarea
          aria-label={field.prompt || "Your answer"}
          className="composer__input"
          disabled={busy || !types}
          onChange={(event) =>
            updateQuestionSession(sessionKey, {
              drafts: withQuestionDraft(
                session.drafts,
                field.id,
                typeQuestionAnswer(field, draft, event.target.value),
              ),
            })
          }
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              // Safari can deliver the Enter that confirms a candidate after compositionend.
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              if (!event.repeat) submit();
            } else if (event.key === "Escape" && onEscape) {
              event.preventDefault();
              onEscape();
            }
          }}
          onPaste={handlePaste}
          placeholder={placeholder}
          ref={fieldRef}
          rows={1}
          value={draft.typed}
        />
        <div className="composer__footer">
          {questionTakesFiles(field) ? (
            <>
              <button
                aria-label="Attach photos or files"
                className="composer__attach"
                disabled={!takesFiles}
                onClick={() => fileInputRef.current?.click()}
                title="Attach photos or files"
                type="button"
              >
                <Icon name="plus" />
              </button>
              <input
                aria-hidden
                hidden
                multiple
                onChange={(event) => {
                  add([...(event.target.files ?? [])]);
                  // Choosing the same file again is a second attachment, not no change.
                  event.target.value = "";
                }}
                ref={fileInputRef}
                tabIndex={-1}
                type="file"
              />
            </>
          ) : null}
          <span className="composer__answer-space" />
          {showStop ? (
            <button
              aria-label={stopLabel}
              className="composer__stop"
              disabled={stopping || disabled}
              onClick={() => void onStop?.()}
              title="Stop"
              type="button"
            >
              <Icon name="stop" />
            </button>
          ) : null}
          {!showStop || step.kind !== "blocked" ? (
            <AnswerButton bind={delay.bind} disabled={disabled} read={read} request={request} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

const noFiles: ReturnType<AnswerFiles["of"]> = [];
const noChips: readonly never[] = [];
const noneSending: ReadonlySet<string> = new Set();
const ignorePlace = () => undefined;
