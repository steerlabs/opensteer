import { useDockFocus } from "../shell/use-dock-focus.js";
import { questionTakesTyping, type HostClient, type SurfaceModel } from "@opensteer/client/host";
import { attachmentMaxBytes } from "@opensteer/core";
import type { ComposerEditorHandle } from "@opensteer/client/references";
import { useRef, type ReactNode } from "react";
import { useTabDockYield } from "../shell/tab-dock-room.js";
import { StyleSheet, TextInput, View, useWindowDimensions } from "react-native";
import { color, controlFontScaleLimit, space, type } from "../theme.js";
import { ComposerAction } from "../ui/composer-action.js";
import { ComposerEditor } from "../ui/composer-editor.js";
import { AnswerFileShelf, useAnswerShelf } from "./answer-attach.js";
import { AttachMenu } from "./attach-menu.js";
import { ComposerBar, composerLaneHeight } from "./composer-bar.js";
import { requestAnswerMaxLength } from "./request-form-model.js";
import type { ThreadMutationGate } from "./thread-mutation-gate.js";
import { useQuestionAnswering } from "./use-question-answering.js";

/**
 * The composer while a question is open: what is typed here is the answer to
 * the question in view on the card above, never a message, so the Thread's
 * draft is exactly where it was when the question has gone. A question that
 * takes files gets the message field's `+` for photos and files, its shelf, and
 * its editor, which takes pasted photos; they go with the answer. An
 * unreachable computer never locks it: Answer then says "Not sent" on the card
 * above. An asleep main computer does: Stop and Answer wait, with `awayReason`
 * saying why.
 */
export function AnswerBar(props: {
  readonly awayReason: string | null;
  readonly canRespond: boolean;
  readonly canStartResponse: () => boolean;
  readonly gate: ThreadMutationGate;
  readonly hostClient: HostClient;
  /** Null when no Run is holding this question open to stop. */
  readonly onStop: (() => void) | null;
  readonly stopBusy: boolean;
  readonly stopLabel: string;
  readonly surface: SurfaceModel;
  readonly tabDock?: boolean;
}): ReactNode {
  const input = useRef<ComposerEditorHandle>(null);
  const question = useQuestionAnswering({
    canRespond: props.canRespond,
    canStartResponse: props.canStartResponse,
    gate: props.gate,
    hostClient: props.hostClient,
    surface: props.surface,
  });
  const { actionLabel, draft, field, fieldFiles, files, finishes, hasAnswer, responder, step } =
    question;
  const focus = useDockFocus(props.tabDock === true, question.takesFiles ? input : undefined);
  useTabDockYield(props.tabDock === true && focus.focused);
  const { session } = responder;
  const typing = questionTakesTyping(field);
  const sending = session.pendingId !== null;
  const { fontScale } = useWindowDimensions();
  const shelf = useAnswerShelf(fieldFiles, files.notice, sending);
  const placeholder = !typing
    ? "Choose an answer above"
    : question.takesFiles
      ? "Type or attach your answer…"
      : (field.choices?.length ?? 0) === 0
        ? "Type your answer…"
        : "Type your own answer…";
  const label = field.prompt === "" ? "Your answer" : field.prompt;
  const write = (typed: string) => question.type(typed.slice(0, requestAnswerMaxLength));
  return (
    <ComposerBar
      action={
        !hasAnswer &&
        draft.typed.trim() === "" &&
        fieldFiles.length === 0 &&
        props.onStop !== null ? (
          <ComposerAction
            busy={props.stopBusy}
            disabled={props.stopBusy || props.awayReason !== null}
            kind="stop"
            label={props.stopLabel}
            onPress={props.onStop}
          />
        ) : (
          <ComposerAction
            busy={session.pendingId === "form"}
            disabled={step.kind === "blocked" || session.pendingId !== null}
            kind={finishes ? "send" : "next"}
            label={actionLabel}
            onPress={question.advance}
          />
        )
      }
      field={
        <View style={styles.lane}>
          {question.takesFiles ? (
            <ComposerEditor
              ref={input}
              accessibilityLabel={label}
              editable={!sending}
              maxHeight={type.body.lineHeight * 6 * Math.min(fontScale, controlFontScaleLimit)}
              maxImageBytes={attachmentMaxBytes}
              onFocus={focus.onFocus}
              onBlur={focus.onBlur}
              onChangeText={write}
              onPasteImages={(pasted) => void files.paste(field.id, pasted)}
              paddingVertical={space[8]}
              placeholder={placeholder}
              style={styles.editor}
              value={draft.typed}
            />
          ) : (
            <TextInput
              accessibilityLabel={label}
              cursorColor={color.ember}
              editable={typing && !sending}
              maxFontSizeMultiplier={controlFontScaleLimit}
              maxLength={requestAnswerMaxLength}
              multiline
              onFocus={focus.onFocus}
              onBlur={focus.onBlur}
              onChangeText={write}
              placeholder={placeholder}
              placeholderTextColor={color.muted}
              selectionColor={color.ember}
              style={styles.input}
              value={draft.typed}
            />
          )}
        </View>
      }
      {...(question.takesFiles
        ? {
            leading: (
              <AttachMenu
                blocked={sending ? "Your answer is on its way." : null}
                held={files.items.length}
                holder="answer"
                onPick={(from) => void files.pick(field.id, from)}
                onTake={(photo) => void files.take(field.id, photo)}
                tabs={null}
              />
            ),
            shelf: (
              <AnswerFileShelf
                files={files}
                hostClient={props.hostClient}
                sending={sending}
                shelf={shelf}
              />
            ),
          }
        : {})}
      shape="capsule"
    />
  );
}

const styles = StyleSheet.create({
  editor: { flex: 1 },
  input: {
    color: color.text,
    fontSize: type.body.fontSize,
    fontWeight: type.body.fontWeight,
    includeFontPadding: false,
    maxHeight: type.body.lineHeight * 6,
    paddingHorizontal: space[14],
    paddingVertical: space[8],
    textAlignVertical: "top",
  },
  lane: { flex: 1, justifyContent: "center", minHeight: composerLaneHeight },
});
