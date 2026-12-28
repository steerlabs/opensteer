import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import { formatRelativeTime, messageAuthorName, type HostClient } from "@opensteer/client/host";
import type { ThreadMessagePage } from "@opensteer/protocol";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type ListRenderItemInfo,
} from "react-native";
import { threadReturn } from "../navigation-state.js";
import { color, radius, space, touchTarget, type } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { AppText, SecondaryButton } from "../ui/primitives.js";
import { useListContentInsets } from "../ui/screen.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { unreadyIssue } from "../ui/client-feedback.js";
import { useAttachedHost } from "./deployment-gate.js";
import { DeploymentSheetGate } from "./sheet-gate.js";

/** The Host's cap on a query; a longer one is refused, so it is not sent. */
const queryLimit = 256;

/** One canonical message, exactly as the Host's search returns it. */
type FoundMessage = ThreadMessagePage["messages"][number];

export type ThreadFindScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly threadId: string;
}>;

/**
 * Find in conversation.
 *
 * The query runs on the Host over this thread's own messages, and every result
 * is addressed by its exact source id. Opening one loads the messages around
 * it and leaves the reader there; it never guesses a position from text. The
 * sheet's one way out is its bar's Close.
 */
export function ThreadFindScreen(props: ThreadFindScreenProps): ReactNode {
  const { deploymentId, threadId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={findTitle} />;
  return <ThreadFind deploymentId={deploymentId} hostClient={hostClient} threadId={threadId} />;
}

function ThreadFind(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly threadId: string;
}): ReactNode {
  const navigation = useNavigation();
  const listInsets = useListContentInsets(space[24]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<readonly FoundMessage[] | null>(null);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const opening = useRef(false);

  const search = useCallback(
    (before?: string): void => {
      const trimmed = query.trim();
      if (trimmed === "" || searching) return;
      // The computer does the searching, so out of its reach nothing is asked and the line says why.
      const unready = unreadyIssue(props.hostClient, "searched");
      if (unready !== null) {
        setFailure(presentClientIssue(unready).title);
        return;
      }
      setSearching(true);
      setFailure(null);
      void props.hostClient
        .searchThreadMessages({
          query: trimmed.slice(0, queryLimit),
          threadId: props.threadId,
          ...(before === undefined ? {} : { before }),
        })
        .then((page) => {
          const hits = [...page.messages].reverse();
          setResults((current) =>
            before !== undefined && current !== null ? [...current, ...hits] : hits,
          );
          setNextBefore(page.window.nextBefore ?? null);
        })
        .catch((error: unknown) => {
          if (clientIssue(error, { operation: "read", label: "search" }) !== null)
            setFailure("Couldn't search this conversation.");
        })
        .finally(() => setSearching(false));
    },
    [props.hostClient, props.threadId, query, searching],
  );

  /**
   * Goes back to the conversation naming one exact source id.
   *
   * The pane owns the jump, as it does for a notification or a link: it is
   * what knows to hold the reader in the historical window it loads, and to
   * offer the way back to the live conversation.
   */
  const open = useCallback(
    (messageId: string): void => {
      if (opening.current) return;
      opening.current = true;
      const destination = {
        deploymentId: props.deploymentId,
        messageId,
        threadId: props.threadId,
      };
      if (threadReturn(navigation.getState()?.routes ?? [], destination) === "pop-to") {
        // Back to the task this sheet was opened over, never a second copy of it.
        navigation.dispatch(StackActions.popTo("Thread", destination));
        return;
      }
      navigation.goBack();
      navigation.dispatch(StackActions.push("Thread", destination));
    },
    [navigation, props.deploymentId, props.threadId],
  );

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<FoundMessage>) => (
      <Pressable
        accessibilityHint="Opens the conversation at this message"
        accessibilityRole="button"
        onPress={() => open(item.id)}
        style={({ pressed }) => [styles.result, pressed && styles.pressed]}
      >
        <View style={styles.resultHead}>
          <AppText role="secondaryMedium">{messageAuthorName(item.author)}</AppText>
          <AppText role="caption" tone="muted">
            {formatRelativeTime(item.createdAt)}
          </AppText>
        </View>
        <AppText numberOfLines={3} role="secondary" tone="muted">
          {excerpt(item)}
        </AppText>
      </Pressable>
    ),
    [open],
  );

  // The list is the sheet's own child, as iOS sizes it to each detent; the bar and the field
  // are its held first row, running to the sheet's edges, and the results scroll beneath them.
  return (
    <FlatList
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={listInsets}
      data={results ?? []}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      keyExtractor={(item) => item.id}
      ListEmptyComponent={
        results === null ? (
          <AppText role="secondary" style={styles.hint} tone="muted">
            Search this conversation’s messages. A result opens the messages around it.
          </AppText>
        ) : (
          <AppText role="secondary" style={styles.hint} tone="muted">
            No matching messages.
          </AppText>
        )
      }
      ListFooterComponent={
        searching ? (
          <View style={styles.footer}>
            <ActivityIndicator color={color.muted} size="small" />
          </View>
        ) : nextBefore === null || results === null || results.length === 0 ? undefined : (
          <View style={styles.footer}>
            <SecondaryButton compact label="Older matches" onPress={() => search(nextBefore)} />
          </View>
        )
      }
      ListHeaderComponent={
        <View style={styles.held}>
          <SheetBar onClose={() => navigation.goBack()} title={findTitle} />
          <View
            style={[
              styles.header,
              { paddingLeft: listInsets.paddingLeft, paddingRight: listInsets.paddingRight },
            ]}
          >
            <View style={styles.field}>
              <TextInput
                accessibilityHint="Searches this conversation's messages"
                accessibilityLabel="Find in conversation"
                autoFocus
                maxLength={queryLimit}
                onChangeText={setQuery}
                onSubmitEditing={() => search()}
                placeholder="Find in conversation…"
                placeholderTextColor={color.mutedDim}
                returnKeyType="search"
                style={styles.input}
                value={query}
              />
            </View>
            {failure === null ? null : (
              <ActionLine
                line={{
                  key: failure,
                  text: failure,
                  tone: "muted",
                  link: { label: "Try again", onPress: () => search() },
                }}
              />
            )}
          </View>
        </View>
      }
      ListHeaderComponentStyle={{
        marginLeft: -listInsets.paddingLeft,
        marginRight: -listInsets.paddingRight,
      }}
      renderItem={renderItem}
      stickyHeaderIndices={[0]}
      style={styles.sheet}
    />
  );
}

const findTitle = "Find";

function excerpt(message: FoundMessage): string {
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return text === "" ? "(attachment only)" : text;
}

const styles = StyleSheet.create({
  field: {
    backgroundColor: color.surface,
    borderRadius: radius.md,
    minHeight: touchTarget,
    paddingHorizontal: space[12],
    justifyContent: "center",
  },
  footer: { alignItems: "center", paddingVertical: space[16] },
  header: { gap: space[10], paddingBottom: space[8], paddingTop: space[8] },
  // Held over the results as they scroll beneath it, so it is as opaque as the sheet.
  held: { backgroundColor: color.surfaceElevated },
  hint: { paddingVertical: space[16] },
  input: { color: color.text, fontSize: type.secondary.fontSize, paddingVertical: space[8] },
  pressed: { backgroundColor: color.surface },
  result: {
    borderRadius: radius.md,
    gap: space[2],
    minHeight: touchTarget,
    paddingHorizontal: space[8],
    paddingVertical: space[10],
  },
  resultHead: { flexDirection: "row", gap: space[8], justifyContent: "space-between" },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
});
