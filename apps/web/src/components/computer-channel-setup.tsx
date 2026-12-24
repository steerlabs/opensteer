import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { ChannelComputer, ChannelProviderManifest } from "@opensteer/channel-core";
import {
  agentWords,
  computerChannelSetup,
  mutationIdempotencyKey,
  type ChatScreenHost,
} from "@opensteer/client/host";
import { pluginPath, pluginsPath } from "./plugins/plugin-paths.js";
import { act, failureWords } from "./use-action.js";
import { InlineFailure, Notice } from "./notice.js";

type Created = Extract<
  Awaited<ReturnType<ChatScreenHost["dispatch"]>>,
  { readonly type: "channel.connection.computer.create" }
>;

/**
 * Setting up a channel whose transport runs on one of your own computers —
 * iMessage through a Mac signed into an Apple account kept for the bot. There
 * is nothing to paste: the Mac is the credential, its Messages plugin the
 * permission. Which Macs can do it, and what one is missing, is what the Home
 * says, read again while this is open. Who "me" is comes after, by a code sent
 * from your own account.
 */
export function ComputerChannelSetup({
  computers,
  hostClient,
  onCancel,
  onCreated,
  provider,
}: {
  readonly computers: readonly ChannelComputer[];
  readonly hostClient: Pick<ChatScreenHost, "dispatch">;
  readonly onCancel: () => void;
  readonly onCreated: (created: Created) => void;
  readonly provider: ChannelProviderManifest;
}) {
  const { missing, ready } = computerChannelSetup(computers, provider.provider);
  const [chosen, setChosen] = useState<string | null>(null);
  // The Mac chosen, while it can still do it.
  const runnerId = (ready.find((computer) => computer.runnerId === chosen) ?? ready[0])?.runnerId;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!runnerId) return;
    setPending(true);
    setError(null);
    try {
      const result = await act(
        null,
        { label: "set up this channel", done: "set up", happened: "this channel was set up" },
        () =>
          hostClient.dispatch({
            idempotencyKey: mutationIdempotencyKey("channel-computer-connection"),
            provider: provider.provider,
            runnerId,
            type: "channel.connection.computer.create",
          }),
      );
      if (result.type !== "channel.connection.computer.create") {
        setError("The channel could not be set up.");
        return;
      }
      onCreated(result);
    } catch (reason) {
      setError(failureWords(reason) ?? "The channel could not be set up.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="section" onSubmit={(event) => void submit(event)}>
      <p className="section__hint">
        Sign a Mac into Messages with an Apple account kept for the bot. Once it is connected, link
        your own iMessage account with a code, then add a chat.
      </p>
      {missing ? (
        <Notice live>
          <p>
            {missing.text}
            {missing.link ? (
              <>
                {" "}
                <Link
                  className="settings-link"
                  to={
                    missing.link.pluginId
                      ? pluginPath(missing.link.pluginId)
                      : `${pluginsPath}/catalog`
                  }
                >
                  {agentWords(
                    missing.link.pluginId
                      ? "messaging.computer.plugin"
                      : "messaging.computer.catalog",
                  )}
                </Link>
              </>
            ) : null}
          </p>
        </Notice>
      ) : (
        <label className="field">
          <span className="field__label">Mac</span>
          <select onChange={(event) => setChosen(event.currentTarget.value)} value={runnerId}>
            {ready.map((computer) => (
              <option key={computer.runnerId} value={computer.runnerId}>
                {computer.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="form-actions">
        {error ? <InlineFailure>{error}</InlineFailure> : null}
        <button className="btn" disabled={pending} onClick={onCancel} type="button">
          Back
        </button>
        <button className="btn btn--primary" disabled={pending || !runnerId} type="submit">
          {pending ? "Checking…" : `Connect ${provider.label}`}
        </button>
      </div>
    </form>
  );
}
