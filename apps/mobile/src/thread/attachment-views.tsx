import { visualMediaType, isPlayableMedia } from "@opensteer/shared/transcriptMedia";
import { TranscriptMedia } from "../markdown/transcript-media.js";
import { TranscriptVisual } from "../markdown/transcript-visual.js";
import { attachmentDetail } from "@opensteer/client/composer-shelf";
import { clientIssue, feedbackActions } from "@opensteer/client/feedback";
import type { HostClient } from "@opensteer/client/host";
import { AttachmentIdSchema, type ArtifactContentPart } from "@opensteer/core";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from "react-native";
import { TranscriptImageContext } from "@opensteer/client/react";
import { ImageHold, personalImageSource } from "../images/image-actions.js";
import { shareChatAttachment } from "../platform/attachment-draft-files.js";
import { color, material, radius, space, touchTarget } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { RowSubtitle, type ActionLineValue } from "../ui/action-line.js";
import { issueLine, unreadyIssue } from "../ui/client-feedback.js";

/**
 * The Thread's own client, which a transcript's rows read the files messages
 * carry through on demand. Without one the files are named but cannot be opened.
 */
export const TranscriptHostClientContext = createContext<HostClient | null>(null);

/**
 * The files a sent message carries, in the order they were sent. Opening one
 * reads the Host's original and hands it to the system share sheet, which
 * previews what it can and saves the rest.
 */
export function MessageAttachments(props: {
  readonly align?: "start" | "end";
  readonly attachments: readonly ArtifactContentPart[];
  /** Still on this phone: the Home has nothing to play or show of it yet, so each is named. */
  readonly local?: boolean;
  /** The message's words, which name its visual rather than standing above it. */
  readonly title?: string;
}): ReactNode {
  const client = useContext(TranscriptHostClientContext);
  if (props.attachments.length === 0) return null;
  return (
    <View style={[styles.sent, props.align === "start" && styles.start]}>
      {props.attachments.map((part) => {
        const id = AttachmentIdSchema.safeParse(part.artifactId).data;
        const shown =
          props.local !== true &&
          id !== undefined &&
          client?.getSnapshot().transcriptMediaAvailable === true;
        if (shown && part.mediaType === visualMediaType)
          return (
            <TranscriptVisual
              key={part.artifactId}
              source={{ kind: "attachment", attachmentId: id }}
              title={props.title?.trim() || part.name}
            />
          );
        return shown &&
          isPlayableMedia(part.mediaType) &&
          !(part.mediaType === "application/pdf" && Platform.OS === "android") ? (
          <View key={part.artifactId} style={{ width: "100%", gap: space[6] }}>
            <TranscriptMedia
              title={part.name}
              source={{
                kind: "attachment",
                attachmentId: id,
              }}
            />
            <SentChip client={client} part={part} />
          </View>
        ) : (
          <SentChip client={client} key={part.artifactId} part={part} />
        );
      })}
    </View>
  );
}

function SentChip(props: {
  readonly client: HostClient | null;
  readonly part: ArtifactContentPart;
}): ReactNode {
  const { client, part } = props;
  const threadId = useContext(TranscriptImageContext)?.threadId ?? null;
  const [opening, setOpening] = useState(false);
  // How the last open went, in the detail's place.
  const [line, setLine] = useState<ActionLineValue | null>(null);
  useEffect(() => {
    if (line?.tone !== "muted" || line.link) return;
    const timer = setTimeout(() => setLine(null), 6_000);
    return () => clearTimeout(timer);
  }, [line]);
  const detail = attachmentDetail(part.name, part.mediaType, part.sizeBytes);
  // Its own row: iOS's hold menu lays what it holds out as a column.
  const face = (
    <View style={styles.sentFace}>
      <Symbol name="doc.text" size={16} tint={color.muted} />
      <View style={styles.chipText}>
        <AppText numberOfLines={1} role="secondary">
          {part.name}
        </AppText>
        <RowSubtitle line={line} subtitle={detail} />
      </View>
      {opening ? <ActivityIndicator color={color.muted} size="small" /> : null}
    </View>
  );
  if (client === null) {
    return (
      <View accessibilityLabel={`${part.name}, ${detail}`} style={styles.sentChip}>
        {face}
      </View>
    );
  }
  const open = () => {
    // Opening reads the file, so out of reach it is answered at once.
    const key = `open:${part.artifactId}:${Date.now()}`;
    const unready = unreadyIssue(client, "opened");
    if (unready !== null) return setLine(issueLine(unready, key));
    setLine(null);
    setOpening(true);
    void shareChatAttachment(client, part.artifactId, part.name)
      .catch((error: unknown) => {
        const issue = clientIssue(error, { operation: "read", label: "this attachment" });
        if (issue !== null)
          setLine(issueLine(issue, key, { label: feedbackActions.tryAgain, onPress: open }));
      })
      .finally(() => setOpening(false));
  };
  if (part.mediaType.startsWith("image/")) {
    return (
      <ImageHold
        source={personalImageSource(
          client,
          threadId,
          { kind: "attachment", attachmentId: AttachmentIdSchema.parse(part.artifactId) },
          part.name,
        )}
        shareOnPress
        style={styles.sentChip}
      >
        {face}
      </ImageHold>
    );
  }
  return (
    <Pressable
      accessibilityHint="Opens it to view or save"
      accessibilityLabel={`${part.name}, ${detail}`}
      accessibilityRole="button"
      accessibilityState={{ busy: opening, disabled: opening }}
      disabled={opening}
      onPress={open}
      style={({ pressed }) => [styles.sentChip, pressed && styles.pressed]}
    >
      {face}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chipText: { flex: 1, minWidth: 0 },
  pressed: { ...material.platePressed },
  sent: { alignItems: "flex-end", gap: space[6] },
  start: { alignItems: "flex-start" },
  sentChip: {
    ...material.plate,
    borderRadius: radius.md,
    justifyContent: "center",
    maxWidth: "100%",
    minHeight: touchTarget,
    paddingHorizontal: space[10] - (1 - StyleSheet.hairlineWidth),
    paddingVertical: space[6] - (1 - StyleSheet.hairlineWidth),
    width: 260,
  },
  sentFace: { alignItems: "center", flexDirection: "row", gap: space[10] },
});
