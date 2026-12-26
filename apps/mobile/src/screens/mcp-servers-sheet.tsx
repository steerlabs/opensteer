import type { EnvironmentSummary, HarnessSummary, HostClient } from "@opensteer/client/host";
import { mcpServerIcon, mcpServerNote, mcpServersNote } from "@opensteer/client/host";
import { useMcpServers } from "@opensteer/client/react";
import type { McpServer } from "@opensteer/protocol";
import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { color, space, touchTarget } from "../theme.js";
import { IntegrationIcon } from "../ui/integration-icon.js";
import { AppText, SecondaryButton, Toggle } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";

/** The MCP servers in the person's own setup of an engine, with one control for each. */
export function McpServersSheet(props: {
  readonly account: HarnessSummary;
  readonly engineName: string;
  readonly environment: EnvironmentSummary | undefined;
  readonly host: HostClient;
  readonly onClose: () => void;
  readonly onSignIn: (server: McpServer, onDone: () => void) => void;
}): ReactNode {
  const view = useMcpServers(props.host, props.environment, props.account);
  const [failure, setFailure] = useState<string | null>(null);
  const list = view?.list;
  useEffect(() => list?.look(), [list]);
  const problem = view === null ? "This computer is offline." : (failure ?? view.error);
  return (
    <Sheet onClose={props.onClose} open title="MCP servers">
      <View style={styles.list}>
        {problem === null ? null : (
          <View style={styles.row}>
            <AppText role="secondary" style={styles.words} tone="danger">
              {problem}
            </AppText>
            {view?.error ? (
              <SecondaryButton
                busy={view.reading}
                compact
                label="Try again"
                onPress={() => void view.list.read()}
              />
            ) : null}
          </View>
        )}
        {view === null ? null : view.servers === null ? (
          view.error === null ? (
            <ActivityIndicator accessibilityLabel="Checking MCP servers" color={color.ember} />
          ) : null
        ) : (
          <>
            {view.servers.map((server) => (
              <McpServerRow
                checking={view.reading}
                key={server.name}
                mayAdd={view.refused === null}
                onRetry={() => void view.list.read()}
                onSignIn={() => props.onSignIn(server, () => view.list.signedIn(server.name))}
                onSwitch={(enabled) => {
                  setFailure(null);
                  view.list
                    .setEnabled(server.name, enabled)
                    .catch((cause: unknown) => setFailure((cause as Error).message));
                }}
                saving={view.saving.has(server.name)}
                server={server}
              />
            ))}
            <AppText role="caption" tone="muted">
              {mcpServersNote(props.engineName, view.servers, view.refused)}
            </AppText>
          </>
        )}
      </View>
    </Sheet>
  );
}

function McpServerRow(props: {
  readonly checking: boolean;
  /** Whether it may be signed in to and turned on. */
  readonly mayAdd: boolean;
  readonly onRetry: () => void;
  readonly onSignIn: () => void;
  readonly onSwitch: (enabled: boolean) => void;
  readonly saving: boolean;
  readonly server: McpServer;
}): ReactNode {
  const { fixed, status, title } = props.server;
  const note = mcpServerNote(props.server);
  return (
    <View style={styles.row}>
      <IntegrationIcon definitionId={mcpServerIcon(title)} name={title} size={28} />
      <View style={styles.words}>
        <AppText role="body" {...(status === "off" ? { tone: "muted" as const } : {})}>
          {title}
        </AppText>
        {note === null ? null : (
          <AppText numberOfLines={2} role="caption" tone="muted">
            {note}
          </AppText>
        )}
      </View>
      {status === "failed" ? (
        <SecondaryButton
          accessibilityLabel={`Try ${title} again`}
          busy={props.checking}
          compact
          label="Try again"
          onPress={props.onRetry}
        />
      ) : status === "sign-in" ? (
        props.mayAdd ? (
          <SecondaryButton
            accessibilityLabel={`Sign in to ${title}`}
            compact
            label="Sign in"
            onPress={props.onSignIn}
          />
        ) : (
          <AppText role="caption" tone="muted">
            Not signed in
          </AppText>
        )
      ) : fixed ? (
        <AppText role="caption" tone="muted">
          Always on
        </AppText>
      ) : (
        <Toggle
          accessibilityLabel={`Use ${title}`}
          disabled={props.saving || (status === "off" && !props.mayAdd)}
          onChange={props.onSwitch}
          value={status === "on"}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: space[8], paddingHorizontal: space[20], paddingVertical: space[12] },
  row: { alignItems: "center", flexDirection: "row", gap: space[12], minHeight: touchTarget },
  words: { flex: 1 },
});
