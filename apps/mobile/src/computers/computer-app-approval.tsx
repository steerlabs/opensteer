import { accessCopy } from "@opensteer/client/access";
import { agentAskAnswers } from "@opensteer/client/host";
import { clientIssue, presentClientIssue } from "@opensteer/client/feedback";
import { Pressable, StyleSheet, View } from "react-native";
import { AppText, CodeBlock, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";
import { Symbol } from "../ui/symbol.js";
import { useComputerAppApproval as useOwnerComputerAppApproval } from "@opensteer/client/react";
import type { ComputerAppApprovalView } from "@opensteer/client/integrations";
import type { HostClient } from "@opensteer/client/host";
import { useState, type ReactNode } from "react";

import { color, controlFontScaleLimit, material, radius, space } from "../theme.js";
import { MacAppIcon } from "./app-mark.js";

/**
 * `content` is the review itself, named `title`; `dialog` puts it in its own sheet, over a page.
 * Nothing is presented over a sheet, so a route sheet shows `title` and `content` as a step of
 * its own, whose Back is `close`, which ends the review unanswered.
 */
export function useComputerAppApproval(hostClient: HostClient) {
  const { ask, review, view, error, busy, close, answer } = useOwnerComputerAppApproval(hostClient);
  const content =
    review && view ? (
      <ApprovalReview
        // A new review starts closed.
        key={review.request.id}
        answer={answer}
        busy={busy}
        error={error}
        hostClient={hostClient}
        view={view}
      />
    ) : null;
  const dialog =
    content === null || view === null ? null : (
      <Sheet onClose={close} open title={view.title}>
        <View style={styles.dialog}>{content}</View>
      </Sheet>
    );
  return { ask, close, content, dialog, title: view?.title ?? null };
}

function ApprovalReview(props: {
  readonly answer: (decision: "allow" | "deny") => Promise<void>;
  readonly busy: boolean;
  readonly error: string | null;
  readonly hostClient: HostClient;
  readonly view: ComputerAppApprovalView;
}) {
  const { view } = props;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const error = props.error;
  return (
    <View style={styles.review}>
      <View style={styles.identity}>
        <ApprovalMark hostClient={props.hostClient} view={view} />
        <View style={styles.identityText}>
          <AppText role="bodyMedium">{view.name}</AppText>
          {view.context ? (
            <AppText numberOfLines={2} role="caption" tone="muted">
              {view.context}
            </AppText>
          ) : null}
        </View>
      </View>
      <View style={styles.abilities}>
        {view.abilities.map((ability) => (
          <View key={ability.text} style={styles.ability}>
            <Symbol
              name={ability.allowed ? "checkmark" : "xmark"}
              size={14}
              tint={ability.allowed ? color.green : color.muted}
              weight="semibold"
            />
            <AppText
              role="secondary"
              style={styles.abilityText}
              tone={ability.allowed ? "soft" : "muted"}
            >
              {ability.text}
            </AppText>
          </View>
        ))}
      </View>
      {view.warning ? (
        <View style={styles.warning}>
          <Symbol name="exclamationmark.triangle.fill" size={14} tint={color.amber} />
          <AppText role="caption" style={styles.warningText}>
            {view.warning}
          </AppText>
        </View>
      ) : null}
      {view.details ? (
        <View style={styles.details}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: detailsOpen }}
            hitSlop={space[8]}
            onPress={() => setDetailsOpen((open) => !open)}
            style={styles.disclosure}
          >
            <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
              {view.details.label}
            </AppText>
            <Symbol
              name={detailsOpen ? "chevron.down" : "chevron.right"}
              size={10}
              tint={color.muted}
              weight="semibold"
            />
          </Pressable>
          {detailsOpen ? <CodeBlock text={view.details.text} /> : null}
        </View>
      ) : null}
      {error ? (
        <AppText role="secondary" tone="danger">
          {error}
        </AppText>
      ) : null}
      <View style={styles.answers}>
        <View style={styles.answer}>
          <SecondaryButton
            disabled={props.busy}
            label={agentAskAnswers.notNow}
            onPress={() => void props.answer("deny")}
          />
        </View>
        <View style={styles.answer}>
          <PrimaryButton
            disabled={props.busy}
            label={accessCopy.always}
            onPress={() => void props.answer("allow")}
          />
        </View>
      </View>
    </View>
  );
}

function ApprovalMark(props: {
  readonly hostClient: HostClient;
  readonly view: ComputerAppApprovalView;
}): ReactNode {
  if (props.view.app)
    return (
      <MacAppIcon
        app={props.view.app}
        hostClient={props.hostClient}
        machineId={props.view.runnerId}
        size={markSize}
      />
    );
  return (
    <View style={styles.glyph}>
      <Symbol name="square.grid.2x2" size={20} tint={color.textSoft} />
    </View>
  );
}

const markSize = 40;

export function ComputerSetupApprovals(props: {
  readonly hostClient: HostClient;
  readonly requests: readonly import("@opensteer/client/integrations").ComputerAppSetupSummary[];
  readonly onChanged: () => Promise<void>;
}) {
  const approval = useComputerAppApproval(props.hostClient);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  async function review(id: string) {
    setBusy(id);
    setError(null);
    try {
      await approval.ask(id);
      await props.onChanged();
    } catch (reason) {
      const issue = clientIssue(reason, { operation: "action", label: "review this approval" });
      if (issue !== null) setError(presentClientIssue(issue).title);
    } finally {
      setBusy(null);
    }
  }
  return (
    <View>
      {approval.dialog}
      {props.requests.map((request) => (
        <View key={request.id}>
          <AppText role="body">
            {request.app?.displayName ??
              ("desktopApp" in request ? request.desktopApp?.displayName : undefined) ??
              (request.kind === "policy" ? "Automatic app approval" : request.definitionId)}
          </AppText>
          <SecondaryButton
            label="Review"
            disabled={busy !== null}
            onPress={() => void review(request.id)}
          />
        </View>
      ))}
      {error ? <AppText role="body">{error}</AppText> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  ability: { alignItems: "center", flexDirection: "row", gap: space[10] },
  abilities: { gap: space[8] },
  abilityText: { flex: 1 },
  answer: { flex: 1 },
  answers: { flexDirection: "row", gap: space[10], marginTop: space[4] },
  details: { gap: space[8] },
  dialog: { paddingHorizontal: space[16], paddingTop: space[8] },
  disclosure: {
    alignItems: "center",
    alignSelf: "flex-start",
    flexDirection: "row",
    gap: space[4],
  },
  glyph: {
    ...material.plate,
    alignItems: "center",
    borderRadius: markSize * 0.225,
    height: markSize,
    justifyContent: "center",
    width: markSize,
  },
  identity: { alignItems: "center", flexDirection: "row", gap: space[12] },
  identityText: { flex: 1, gap: space[2] },
  review: { gap: space[16] },
  warning: {
    alignItems: "flex-start",
    backgroundColor: color.amberWash,
    borderColor: color.amberLine,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[8],
    paddingHorizontal: space[12],
    paddingVertical: space[10],
  },
  warningText: { color: color.amber, flex: 1 },
});
