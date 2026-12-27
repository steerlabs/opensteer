import { SelectableText } from "@opensteer/mobile-selectable-text";
import { RetainedToolImage } from "../markdown/asset-image.js";
import { useThreadTranscript } from "@opensteer/client/react";
import { TranscriptImageContext } from "@opensteer/client/react";
import { AssetImage } from "../markdown/asset-image.js";
import { usePreviewLink } from "../thread/task-preview.js";
import { previewLinks } from "@opensteer/client/host";
import { useToolOutput } from "@opensteer/client/react";
import {
  activityStepHead,
  isTerminalRunEntryStatus,
  thoughtTitle,
  toolBody,
  toolStatusLabel,
  type HostClient,
  type ReasoningEntry,
  type ToolEntry,
} from "@opensteer/client/host";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Markdown } from "../markdown/markdown.js";
import { FileDiffView } from "../thread/file-diff-view.js";
import { useNodeWatch } from "../thread/node-watch.js";
import { color, radius, space, touchTarget, type } from "../theme.js";
import { useCopy } from "../ui/copy-mark.js";
import { ActionLine } from "../ui/action-line.js";
import { AddressSentence } from "../ui/address-text.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText, Notice, monoFontFamily } from "../ui/primitives.js";
import { sentence } from "../ui/sentence-parts.js";
import { Symbol } from "../ui/symbol.js";
import { useContentInsets } from "../ui/pane.js";
import { useGutter } from "../ui/screen.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { useAttachedHost } from "./deployment-gate.js";
import { ConnectionSheetGate, DeploymentSheetGate } from "./sheet-gate.js";

export type ThreadStepScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly entryId: string;
  readonly nodeId?: string;
  readonly threadId: string;
}>;

/**
 * One step of an agent's work, in full: what it ran and what came back.
 *
 * It reads the step from the live transcript rather than taking it as a route
 * parameter, so a command still running keeps printing here, and a step that
 * finishes while the sheet is open says so.
 */
export function ThreadStepScreen(props: ThreadStepScreenProps): ReactNode {
  const { deploymentId, entryId, nodeId, threadId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={stepSheetTitle} />;
  if (nodeId !== undefined)
    return (
      <SubagentStep entryId={entryId} hostClient={hostClient} nodeId={nodeId} threadId={threadId} />
    );
  return <SubscribedStep entryId={entryId} hostClient={hostClient} threadId={threadId} />;
}

/**
 * A subagent's step is never in its conversation's transcript, so the sheet
 * watches that subagent itself while it is open, and its output keeps streaming.
 */
function SubagentStep(props: {
  readonly entryId: string;
  readonly hostClient: HostClient;
  readonly nodeId: string;
  readonly threadId: string;
}): ReactNode {
  const { entryId, hostClient, nodeId, threadId } = props;
  const { snapshot, unreachable } = useNodeWatch(hostClient, threadId, nodeId, true);
  const ready = useConnectionReady(hostClient.connection);
  const entry = snapshot?.entries.find(({ id }) => id === entryId);
  if (entry?.kind === "tool")
    return <ToolDetail tool={entry} hostClient={hostClient} threadId={threadId} />;
  if (entry?.kind === "reasoning")
    return (
      <ThoughtDetail
        // The subagent's own state says whether what it left open still arrives.
        active={snapshot?.node == null || snapshot.node.status === "running"}
        reasoning={entry}
      />
    );
  if (!ready) return <StepAway hostClient={hostClient} />;
  if (!unreachable && (snapshot === null || snapshot.status === "loading"))
    return (
      <Bare>
        <View accessibilityLabel="Loading this step" accessible style={styles.missing}>
          <ActivityIndicator color={color.muted} />
        </View>
      </Bare>
    );
  return <Missing detail="This step is no longer loaded. Open the subagent again to see it." />;
}

function SubscribedStep(props: {
  readonly entryId: string;
  readonly hostClient: HostClient;
  readonly threadId: string;
}): ReactNode {
  const { entries, synchronized } = useThreadTranscript(props.hostClient, props.threadId);
  const ready = useConnectionReady(props.hostClient.connection);
  const entry = entries.find(({ id }) => id === props.entryId);
  if (entry?.kind === "tool")
    return <ToolDetail tool={entry} hostClient={props.hostClient} threadId={props.threadId} />;
  if (entry?.kind === "reasoning") {
    // A thought whose Run has ended arrives no further, whatever state it was left in.
    const run = entries.find(
      (each) => each.kind === "run" && entry.runId !== null && each.runId === entry.runId,
    );
    const active = run?.kind !== "run" || !isTerminalRunEntryStatus(run.status);
    return <ThoughtDetail active={active} reasoning={entry} />;
  }
  if (!synchronized && !ready) return <StepAway hostClient={props.hostClient} />;
  return <Missing detail="This step is no longer loaded. Open the thread again to see it." />;
}

function ToolDetail(props: {
  readonly tool: ToolEntry;
  hostClient: HostClient;
  threadId: string;
}): ReactNode {
  const preview = usePreviewLink(props.hostClient, props.threadId);
  const detail = useToolOutput(props.hostClient, props.threadId, props.tool);
  const tool = detail.tool;
  const head = activityStepHead(tool);
  const body = toolBody(tool);
  const status = [toolStatusLabel(tool), head.duration].filter(Boolean).join(" · ");
  return (
    <Frame label={head.label} status={status} tone={head.tone === "error" ? "amber" : "muted"}>
      <TranscriptImageContext
        value={{
          client: props.hostClient,
          threadId: props.threadId,
        }}
      >
        {detail.images.map((image) => (
          <RetainedToolImage key={image.id} imageId={image.id} />
        ))}
        {tool.output?.images?.map((image) => (
          <AssetImage key={image.path} path={image.path} />
        ))}
      </TranscriptImageContext>
      {preview.view}
      {preview.offered && body.output
        ? previewLinks(body.output).map((url) => (
            <Pressable key={url} accessibilityRole="link" onPress={() => preview.open(url)}>
              <AddressSentence parts={sentence`Open ${url}`} />
            </Pressable>
          ))
        : null}
      {body.summary ? (
        <AppText role="body" selectable tone="soft">
          {body.summary}
        </AppText>
      ) : null}
      {body.command !== null ? <Verbatim label="Command" text={body.command} /> : null}
      {body.files.map((file, index) => (
        <FileDiffView file={file} key={`${index}:${file.path}`} />
      ))}
      {body.argumentsText ? (
        <Verbatim collapsed={body.collapsed} label="Input" text={body.argumentsText} />
      ) : null}
      {detail.loading ? (
        <PlaceholderRows count={1} />
      ) : detail.error ? (
        <ActionLine
          line={{
            key: "output-failed",
            text: "Couldn't load this output.",
            tone: "muted",
            link: { label: "Try again", onPress: detail.reload },
          }}
        />
      ) : body.output ? (
        <Verbatim collapsed={body.collapsed} label={body.outputLabel} text={body.output} />
      ) : tool.state === "running" || body.summary || body.files.length > 0 ? null : (
        <AppText role="secondary" tone="muted">
          No output
        </AppText>
      )}
    </Frame>
  );
}

/**
 * A thought, said once, titled as the trace titles it opened: "Thinking" while
 * it arrives in a live Run, then "Thought for 6s", or "Thought". One its Run
 * left open is a thought, never still Thinking.
 */
function ThoughtDetail(props: {
  readonly active: boolean;
  readonly reasoning: ReasoningEntry;
}): ReactNode {
  const { reasoning } = props;
  return (
    <Frame label={thoughtTitle(reasoning, { active: props.active })} status="" tone="muted">
      <Markdown text={props.reasoning.text} />
    </Frame>
  );
}

function Frame(props: {
  readonly children: ReactNode;
  readonly label: string;
  readonly status: string;
  readonly tone: "amber" | "muted";
}): ReactNode {
  const navigation = useNavigation();
  const insets = useContentInsets();
  const gutter = useGutter();
  // The bar is the list's held first child, so the step scrolls beneath it and the list stays
  // the sheet's own child, which iOS sizes to each detent. The step's own name, whole and
  // selectable, heads what it holds.
  return (
    <ScrollView stickyHeaderIndices={[0]} style={styles.sheet}>
      <SheetBar onClose={() => navigation.goBack()} title={stepSheetTitle} />
      <View
        style={[
          styles.content,
          {
            paddingBottom: insets.bottom + space[24],
            paddingLeft: gutter + insets.left,
            paddingRight: gutter + insets.right,
          },
        ]}
      >
        <View style={styles.head}>
          <AppText role="title" selectable>
            {props.label}
          </AppText>
          {props.status === "" ? null : (
            <AppText
              role="caption"
              style={props.tone === "amber" ? styles.amber : undefined}
              tone="muted"
            >
              {props.status}
            </AppText>
          )}
        </View>
        {props.children}
      </View>
    </ScrollView>
  );
}

/**
 * Verbatim text a person reads here and runs or pastes somewhere else. It
 * wraps rather than scrolling sideways: in a sheet the page itself scrolls,
 * and a second scroller inside it is one a thumb keeps catching by mistake.
 * A `collapsed` section — a whole accessibility tree — stays closed under its
 * name until the reader asks for it.
 */
function Verbatim(props: {
  readonly collapsed?: boolean;
  readonly label: string;
  readonly text: string;
}): ReactNode {
  const [open, setOpen] = useState(props.collapsed !== true);
  const { copied, copy } = useCopy();
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        {props.collapsed === true ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            hitSlop={space[8]}
            onPress={() => setOpen(!open)}
            style={styles.sectionToggle}
          >
            <Symbol name={open ? "chevron.down" : "chevron.right"} size={11} tint={color.muted} />
            <AppText role="caption" tone="muted">
              {props.label}
            </AppText>
          </Pressable>
        ) : (
          <AppText role="caption" style={styles.sectionLabel} tone="muted">
            {props.label}
          </AppText>
        )}
        <Pressable
          accessibilityLabel={copied ? "Copied" : `Copy ${props.label.toLocaleLowerCase()}`}
          accessibilityRole="button"
          hitSlop={space[12]}
          onPress={() => copy(props.text)}
          style={styles.copy}
        >
          <AppText role="caption" tone={copied ? "ember" : "muted"}>
            {copied ? "Copied" : "Copy"}
          </AppText>
        </Pressable>
      </View>
      {open ? (
        <View style={styles.verbatim}>
          <SelectableText
            selectable
            selectionColor={color.selectionHighlight}
            style={[type.caption, styles.verbatimText]}
          >
            {props.text}
          </SelectableText>
        </View>
      ) : null}
    </View>
  );
}

/** A step this phone holds nothing of, while there is no connection to read it over. */
function StepAway(props: { readonly hostClient: HostClient }): ReactNode {
  return (
    <ConnectionSheetGate
      connection={props.hostClient.connection}
      missing="This step isn't saved on this phone, so it needs a connection to open."
      title={stepSheetTitle}
    />
  );
}

function Missing(props: { readonly detail: string }): ReactNode {
  return (
    <Bare>
      <View style={styles.missing}>
        <Notice detail={props.detail} title="This step can't be shown" tone="neutral" />
      </View>
    </Bare>
  );
}

/** The sheet's bar over a state with no step to show. */
function Bare(props: { readonly children: ReactNode }): ReactNode {
  const navigation = useNavigation();
  return (
    <View style={styles.sheet}>
      <SheetBar onClose={() => navigation.goBack()} title={stepSheetTitle} />
      {props.children}
    </View>
  );
}

/** The sheet's name in its bar, whatever the step: the step names itself under it. */
const stepSheetTitle = "Step";

const styles = StyleSheet.create({
  amber: { color: color.amber },
  content: { gap: space[16], paddingTop: space[8] },
  copy: { justifyContent: "center", minHeight: touchTarget / 2 },
  head: { gap: space[4] },
  missing: { flex: 1, justifyContent: "center", padding: space[24] },
  section: { gap: space[6] },
  sectionHead: { alignItems: "center", flexDirection: "row" },
  sectionLabel: { flex: 1 },
  sectionToggle: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[6],
    minHeight: touchTarget / 2,
  },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
  verbatim: {
    backgroundColor: color.surfaceCode,
    borderColor: color.line,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space[12],
    paddingVertical: space[10],
  },
  verbatimText: { color: color.textSoft, fontFamily: monoFontFamily },
});
