import {
  mcpServerIcon,
  mcpServerNote,
  mcpServersNote,
  type EnvironmentSummary,
  type HarnessSummary,
  type HostClient,
} from "@opensteer/client/host";
import { useMcpServers } from "@opensteer/client/react";
import type { McpServer } from "@opensteer/protocol";
import { InlineFailure } from "../../notice.js";
import { IntegrationIcon } from "../../integration-icon.js";
import { LoadingRows } from "../../loading-rows.js";
import { SettingsDisclosure, SettingsSwitch } from "../primitives.js";

/**
 * The MCP servers in the person's own setup of an engine, closed until they want them: one line,
 * and one control for each server. Nothing about them is said anywhere else.
 */
export function McpServersCard({
  account,
  client,
  engineName,
  environment,
  onError,
  onSignIn,
}: {
  readonly account: HarnessSummary;
  readonly client: HostClient;
  readonly engineName: string;
  readonly environment: EnvironmentSummary;
  readonly onError: (message: string) => void;
  readonly onSignIn: ((server: McpServer, onDone: () => void) => void) | null;
}) {
  const view = useMcpServers(client, environment, account);
  if (!view) return null;
  const { error, list, reading, refused, saving, servers, summary } = view;
  return (
    <div className="card">
      <SettingsDisclosure
        icon="server"
        id="mcp-servers"
        onOpen={list.look}
        status={summary}
        title="MCP servers"
      >
        <div className="mcp-servers">
          {error === null ? null : (
            <div className="mcp-servers__failure">
              <InlineFailure>{error}</InlineFailure>
              <button
                className="btn btn--small"
                disabled={reading}
                onClick={() => void list.read()}
                type="button"
              >
                Try again
              </button>
            </div>
          )}
          {servers === null ? (
            error === null ? (
              <LoadingRows label={`Checking ${engineName}’s MCP servers`} rows={3} />
            ) : null
          ) : (
            <>
              {servers.length === 0 ? null : (
                <ul aria-label="MCP servers" className="ai-models__list">
                  {servers.map((server) => (
                    <McpServerRow
                      busy={saving.has(server.name)}
                      checking={reading}
                      key={server.name}
                      onRetry={() => void list.read()}
                      mayAdd={refused === null}
                      onSignIn={
                        onSignIn && (() => onSignIn(server, () => list.signedIn(server.name)))
                      }
                      onSwitch={(enabled) =>
                        void list
                          .setEnabled(server.name, enabled)
                          .catch((cause: unknown) => onError((cause as Error).message))
                      }
                      server={server}
                    />
                  ))}
                </ul>
              )}
              <p className="mcp-servers__note">{mcpServersNote(engineName, servers, refused)}</p>
            </>
          )}
        </div>
      </SettingsDisclosure>
    </div>
  );
}

function McpServerRow({
  busy,
  checking,
  mayAdd,
  onRetry,
  onSignIn,
  onSwitch,
  server,
}: {
  readonly busy: boolean;
  readonly checking: boolean;
  /** Whether it may be signed in to and turned on. */
  readonly mayAdd: boolean;
  readonly onRetry: () => void;
  readonly onSignIn: (() => void) | null;
  readonly onSwitch: (enabled: boolean) => void;
  readonly server: McpServer;
}) {
  const { fixed, status, title } = server;
  const note = mcpServerNote(server);
  return (
    <li className={`ai-model mcp-server${status === "off" ? " is-off" : ""}`}>
      <IntegrationIcon id={mcpServerIcon(title)} name={title} />
      <span className="ai-model__body">
        <span className="ai-model__name">{title}</span>
        {note ? (
          <span className="ai-model__note" title={status === "failed" ? note : undefined}>
            {note}
          </span>
        ) : null}
      </span>
      {status === "failed" ? (
        <button
          aria-label={`Try ${title} again`}
          className="btn btn--small"
          disabled={checking}
          onClick={onRetry}
          type="button"
        >
          {checking ? "Checking…" : "Try again"}
        </button>
      ) : status === "sign-in" ? (
        onSignIn && mayAdd ? (
          <button
            aria-label={`Sign in to ${title}`}
            className="btn btn--small"
            onClick={onSignIn}
            type="button"
          >
            Sign in
          </button>
        ) : (
          <span className="ai-model__note">Not signed in</span>
        )
      ) : fixed ? (
        <span className="ai-model__note">Always on</span>
      ) : (
        <SettingsSwitch
          busy={busy}
          checked={status === "on"}
          disabled={status === "off" && !mayAdd}
          label={`Use ${title}`}
          onChange={onSwitch}
        />
      )}
    </li>
  );
}
