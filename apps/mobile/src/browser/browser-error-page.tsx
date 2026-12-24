import { memo } from "react";
import type { BrowserNavigationError } from "@opensteer/core";
import { I18nManager, ScrollView, StyleSheet, View } from "react-native";
import { color, radius, space } from "../theme.js";
import { AddressSentence } from "../ui/address-text.js";
import { physicalPadding } from "../ui/physical-edges.js";
import { AppText, SecondaryButton } from "../ui/primitives.js";
import { sentence, type SentencePart } from "../ui/sentence-parts.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

function message(
  kind: BrowserNavigationError["kind"],
  host: string | null,
): {
  title: string | readonly SentencePart[];
  detail: string;
  icon: SFSymbolName;
} {
  switch (kind) {
    case "dns":
      return {
        title: host ? sentence`Can’t find ${host}` : "Can’t find this site",
        detail: "Check the address for typos, or search the web instead.",
        icon: "globe",
      };
    case "offline":
      return {
        title: "You’re offline",
        detail: "Check your connection and try again.",
        icon: "wifi.slash",
      };
    case "connection-refused":
    case "timeout":
      return {
        title: host ? sentence`Can’t connect to ${host}` : "Can’t connect to this site",
        detail:
          kind === "timeout"
            ? "The site took too long to respond."
            : "The site refused the connection.",
        icon: "globe",
      };
    case "tls":
      return {
        title: "This connection isn’t private",
        detail: "The site’s identity couldn’t be verified.",
        icon: "lock.open",
      };
    case "blocked":
      return {
        title: "This page is blocked",
        detail: "This browser can’t open the requested address.",
        icon: "shield",
      };
    case "crashed":
      return {
        title: "This page stopped working",
        detail: "Reload the page to continue browsing.",
        icon: "arrow.clockwise",
      };
    case "unknown":
      return {
        title: "Couldn’t load this page",
        detail: "Check the address and try again.",
        icon: "exclamationmark.circle",
      };
  }
}

/** The address and toolbar stay in place. Only the document area is covered. */
export const BrowserErrorPage = memo(function BrowserErrorPage(props: {
  readonly error: BrowserNavigationError | null;
  readonly crashed: boolean;
  readonly onRetry: () => void;
  readonly onSearch: (host: string) => void;
  readonly onBack: (() => void) | null;
  readonly top: number;
  readonly bottom: number;
  /** What covers a page that reaches the screen's sides. */
  readonly sides?: { readonly left: number; readonly right: number } | undefined;
}) {
  const kind = props.crashed ? "crashed" : (props.error?.kind ?? "unknown");
  const host = hostOf(props.error?.failedUrl ?? "");
  const { title, detail, icon } = message(kind, host);
  return (
    <View style={styles.page} testID="browser-error-page">
      <ScrollView
        contentContainerStyle={[
          styles.body,
          {
            paddingTop: props.top + space[24],
            paddingBottom: props.bottom + space[24],
          },
          props.sides &&
            physicalPadding(
              props.sides.left + space[24],
              props.sides.right + space[24],
              I18nManager.isRTL,
            ),
        ]}
      >
        <View style={styles.card} accessibilityLiveRegion="polite">
          <View style={styles.mark}>
            <Symbol name={icon} size={28} tint={color.muted} weight="medium" />
          </View>
          {typeof title === "string" ? (
            <AppText role="title" style={styles.center}>
              {title}
            </AppText>
          ) : (
            <AddressSentence parts={title} role="title" style={styles.center} />
          )}
          <AppText role="body" tone="muted" style={styles.center}>
            {detail}
          </AppText>
          {props.error && (kind === "tls" || kind === "blocked" || kind === "unknown") ? (
            <AppText role="caption" tone="muted" style={styles.center}>
              {props.error.code}
            </AppText>
          ) : null}
          <View style={styles.actions}>
            {kind === "tls" && props.onBack ? (
              <SecondaryButton label="Go back" onPress={props.onBack} />
            ) : null}
            <SecondaryButton
              label={kind === "crashed" ? "Reload page" : "Try again"}

              onPress={props.onRetry}
            />
            {kind === "dns" && host ? (
              <SecondaryButton
                label={sentence`Search for “${host}”`}

                onPress={() => props.onSearch(host)}
              />
            ) : null}
          </View>
        </View>
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  page: { ...StyleSheet.absoluteFill, backgroundColor: color.background },
  body: {
    flexGrow: 1,
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: space[24],
  },
  card: { width: "100%", maxWidth: 360, alignItems: "center", gap: space[12] },
  center: { textAlign: "center" },
  mark: {
    borderRadius: radius.lg,
    padding: space[16],
    backgroundColor: color.surfaceRaised,
    marginBottom: space[4],
  },
  actions: { alignSelf: "stretch", gap: space[8], marginTop: space[12] },
});
