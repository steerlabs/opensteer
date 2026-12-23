import type { PluginConsentLine } from "@opensteer/client/plugins";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, space, type } from "../theme.js";
import { AddressText } from "./address-text.js";
import { AppText } from "./primitives.js";
import { useStackedLayout } from "./stacked-layout.js";
import { Symbol } from "./symbol.js";

const factSymbol = (fact: PluginConsentLine) =>
  fact.key === "credential"
    ? fact.tone === "warn"
      ? "eye"
      : "lock"
    : fact.key === "trust"
      ? "bolt"
      : fact.key === "ai"
        ? "sparkles"
        : fact.tone === "warn"
          ? "exclamationmark.triangle.fill"
          : "shield";

/**
 * One thing connecting an account agrees to, wherever it is asked: a mark, a few words, and each
 * site the credential may reach under them, whole and on a line of its own, apart from any name
 * the plugin gives. A screen reader hears it as one sentence.
 */
export function PluginFact(props: {
  readonly fact: PluginConsentLine;
  readonly role?: "body" | "secondary";
}): ReactNode {
  const { fact, role = "body" } = props;
  const stacked = useStackedLayout();
  return (
    <View
      accessibilityLabel={[fact.text, [fact.note, fact.sites.join(", ")].filter(Boolean).join(" ")]
        .filter(Boolean)
        .join(". ")}
      accessible
      style={stacked ? styles.stacked : styles.fact}
    >
      <View style={[styles.symbol, { height: type[role].lineHeight }]}>
        <Symbol
          name={factSymbol(fact)}
          size={18}
          tint={fact.tone === "warn" ? color.amber : color.muted}
        />
      </View>
      <View style={stacked ? undefined : styles.words}>
        <AppText role={role}>{fact.text}</AppText>
        {fact.note ? (
          <AppText role="caption" tone="muted">
            {fact.note}
          </AppText>
        ) : null}
        {fact.sites.map((site) => (
          <AddressText key={site} role="caption" tone="soft" value={site} />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fact: { flexDirection: "row", gap: space[12] },
  stacked: { gap: space[4] },
  symbol: { justifyContent: "center", width: space[20] },
  words: { flex: 1, minWidth: 0 },
});
