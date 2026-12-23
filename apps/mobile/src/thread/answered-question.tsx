import { formatClockTime } from "@opensteer/client/host";
import { useAnsweredQuestion, type AnsweredQuestionViewProps } from "@opensteer/client/react";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Markdown } from "../markdown/markdown.js";
import { color, space, touchTarget } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { MessageAttachments } from "./attachment-views.js";
import { trace, traceHitSlop, traceIndent, traceRow } from "./trace-styles.js";

/** The trace's glyphs and indent, with a wrapping title and its chevron beside the words. */
export function AnsweredQuestionView(props: AnsweredQuestionViewProps): ReactNode {
  const { answeredAt, open, onToggle, title } = props;
  const content = useAnsweredQuestion(props);
  const heading = (
    <>
      <View style={trace.slot}>
        <Symbol name="questionmark.circle" size={traceRow.glyph} tint={color.mutedDim} />
      </View>
      <AppText role="secondary" style={[trace.label, styles.title, open && trace.labelLifted]}>
        {title}
      </AppText>
      {content.expandable ? (
        <Symbol name={open ? "chevron.down" : "chevron.right"} size={11} tint={color.mutedDim} />
      ) : null}
    </>
  );
  return (
    <View style={styles.root}>
      {content.expandable ? (
        <Pressable
          accessibilityLabel={`Question: ${title}`}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          hitSlop={traceHitSlop}
          onPress={onToggle}
          style={({ pressed }) => [trace.row, pressed && trace.pressed]}
        >
          {heading}
        </Pressable>
      ) : (
        <View style={trace.row}>{heading}</View>
      )}
      <View style={styles.context}>
        {content.detail ? (
          content.plain ? (
            <AppText role="secondary" style={[trace.label, trace.labelLifted]} selectable>
              {content.detail}
            </AppText>
          ) : (
            <Markdown look="trace" excerpt={content.excerpt} text={content.detail} />
          )
        ) : null}
        {content.prompts.map((prompt, index) => (
          <AppText key={index} role="secondary" selectable>
            {prompt}
          </AppText>
        ))}
        {content.issue ? (
          <AppText role="caption" tone="muted">
            {content.issue}
          </AppText>
        ) : null}
        {content.retry ? (
          <Pressable accessibilityRole="button" onPress={content.retry} style={styles.retry}>
            <AppText role="secondaryMedium" tone="ember">
              Try again
            </AppText>
          </Pressable>
        ) : null}
      </View>
      <View style={styles.status}>
        <View style={trace.slot}>
          <Symbol
            name={content.dismissed ? "stop.circle" : "checkmark.circle"}
            size={traceRow.glyph}
            tint={content.dismissed ? color.muted : color.green}
          />
        </View>
        <AppText role="caption" style={[trace.figures, styles.title]} tone="muted">
          {content.status} · {formatClockTime(answeredAt)}
        </AppText>
      </View>
      {content.answers.map(({ prompt, text, attachments }, index) => (
        <View key={index} style={[styles.answer, index > 0 && styles.next]}>
          {prompt ? (
            <AppText role="caption" tone="muted">
              {prompt}
            </AppText>
          ) : null}
          {text ? (
            <AppText role="secondaryMedium" selectable>
              {text}
            </AppText>
          ) : null}
          {attachments.length > 0 ? (
            <MessageAttachments align="start" attachments={attachments} />
          ) : null}
        </View>
      ))}
    </View>
  );
}

const guideStart = traceRow.inset + traceRow.slot / 2;
const styles = StyleSheet.create({
  title: { flexShrink: 1 },
  root: { paddingTop: traceHitSlop.top },
  context: {
    borderStartColor: color.lineStrong,
    borderStartWidth: 1,
    gap: space[8],
    marginStart: guideStart,
    marginBottom: space[4],
    paddingStart: traceIndent - guideStart - 1,
    paddingVertical: space[8],
  },
  status: {
    alignItems: "center",
    flexDirection: "row",
    gap: traceRow.gap,
    paddingStart: traceRow.inset,
  },
  answer: { gap: space[4], marginStart: traceIndent, marginTop: space[4] },
  next: { marginTop: space[12] },
  retry: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
});
