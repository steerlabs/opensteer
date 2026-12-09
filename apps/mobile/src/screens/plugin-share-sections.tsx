import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import type { InstalledPluginView } from "@opensteer/protocol";
import * as Clipboard from "expo-clipboard";
import { useState, type ReactNode } from "react";
import { confirmDestructive } from "./confirm.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";
import { addressDetail } from "../ui/sentence-parts.js";

const when = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

type Hosted = NonNullable<InstalledPluginView["hosted"]>;

/** What the cloud copy is doing, in one line: a publish under way, the last failure, or live. */
export function pluginHostedText(hosted: Hosted): {
  readonly label: string;
  readonly tone: "good" | "attention" | "bad" | "neutral";
  readonly detail?: string;
} {
  if (hosted.operation)
    return {
      label: hosted.operation.cancelling
        ? "Stopping the publish…"
        : `${hosted.live ? "Updating to" : "Publishing"} version ${hosted.operation.sourceVersion}…`,
      tone: "attention",
    };
  if (hosted.failure)
    return {
      label: `Version ${hosted.failure.sourceVersion} didn't go live`,
      tone: "bad",
      detail: hosted.failure.message,
    };
  if (hosted.live)
    return {
      label: `Live · version ${hosted.live.sourceVersion}`,
      tone: "good",
      detail: `Since ${when(hosted.live.deployedAt)}`,
    };
  return { label: "Not live", tone: "neutral" };
}

/**
 * Who else may open a plugin's page (its links, each with Turn off), and its copy in Opensteer's
 * cloud with its logs. Both are the person's alone; neither shows for a plugin without them.
 */
export function usePluginShareSections(input: {
  readonly host: HostClient;
  readonly plugin: Pick<InstalledPluginView, "share" | "hosted"> & {
    readonly plugin: Pick<InstalledPluginView["plugin"], "id" | "name">;
  };
}): { readonly sections: NativeSettingsSection[]; readonly sheet: ReactNode } {
  const { host } = input;
  const { share, hosted } = input.plugin;
  const { id: pluginId, name } = input.plugin.plugin;
  const action = usePluginAction(host, `share:${pluginId}`, "change sharing", "changed");
  const cloud = usePluginAction(host, `hosted:${pluginId}`, "change the cloud copy", "changed");
  const [copied, setCopied] = useState<string | null>(null);
  const [logs, setLogs] = useState(false);
  const sections: NativeSettingsSection[] = [];
  const copy = (key: string, value: string) =>
    void Clipboard.setStringAsync(value).then(
      () => setCopied(key),
      () => action.setError("Copy was blocked."),
    );
  const revoke = (accessId?: string) =>
    action.run(`revoke:${accessId ?? "all"}`, () =>
      host.dispatch({
        type: "plugins.share.revoke",
        pluginId,
        ...(accessId ? { accessId } : {}),
        idempotencyKey: mutationIdempotencyKey("plugins.share.revoke"),
      }),
    );
  if (share) {
    const rows: NativeSettingsRow[] = share.entries.map((entry) => ({
      key: entry.accessId,
      kind: "button",
      label: copied === entry.accessId ? "Link copied" : "Copy link",
      detail: [
        `Made ${when(entry.createdAt)}`,
        entry.expiresAt ? `until ${when(entry.expiresAt)}` : null,
        entry.lastUsedAt ? `last opened ${when(entry.lastUsedAt)}` : "not opened yet",
      ]
        .filter(Boolean)
        .join(" · "),
      disabled: action.pending !== null,
      onPress: () => copy(entry.accessId, entry.link),
      actions: [{ label: "Turn off", destructive: true, onPress: () => revoke(entry.accessId) }],
    }));
    if (share.available)
      rows.push({
        key: "grant",
        kind: "button",
        label: action.pending === "grant" ? "Making a link…" : "Make a link",
        detail: "Anyone with the link can open the page",
        disabled: action.pending !== null,
        onPress: () =>
          action.run("grant", () =>
            host.dispatch({
              type: "plugins.share.grant",
              pluginId,
              kind: "link",
              idempotencyKey: mutationIdempotencyKey("plugins.share.grant"),
            }),
          ),
      });
    if (share.entries.length > 1)
      rows.push({
        key: "private",
        kind: "button",
        label: "Turn off every link",
        destructive: true,
        disabled: action.pending !== null,
        onPress: () =>
          confirmDestructive({
            title: `Make ${name} private?`,
            message: "Every link stops working. Only you can open the page.",
            confirm: "Turn off",
            onConfirm: () => revoke(),
          }),
      });
    if (rows.length || !share.available)
      sections.push({
        key: "share",
        title: "Sharing",
        rows: rows.length ? rows : [{ key: "private", kind: "text", label: "Only you" }],
        footer: action.footer ?? {
          // A cloud copy keeps its links when the page can no longer be shared: they still work.
          text: rows.length
            ? "Each link opens the page without signing in. Turn one off to end it."
            : "People outside this Opensteer can't reach it, so its page can't be shared from here.",
        },
      });
  }
  if (hosted) {
    const status = pluginHostedText(hosted);
    sections.push({
      key: "hosted",
      title: "In the cloud",
      rows: [
        {
          key: "status",
          kind: "status",
          tone: status.tone,
          label: status.label,
          ...(status.detail ? { detail: status.detail } : {}),
        },
        ...(hosted.live
          ? [
              {
                key: "url",
                kind: "button" as const,
                label: copied === "hosted" ? "Address copied" : "Copy its address",
                ...addressDetail(hosted.url),
                onPress: () => copy("hosted", hosted.url),
              },
            ]
          : []),
        {
          key: "logs",
          kind: "button",
          label: "Show logs",
          opens: true,
          onPress: () => setLogs(true),
        },
        ...(hosted.operation && !hosted.operation.cancelling
          ? [
              {
                key: "cancel",
                kind: "button" as const,
                label: "Stop publishing",
                disabled: cloud.pending !== null,
                onPress: () =>
                  cloud.run("cancel", () =>
                    host.dispatch({
                      type: "plugins.hosted.cancel",
                      pluginId,
                      idempotencyKey: mutationIdempotencyKey("plugins.hosted.cancel"),
                    }),
                  ),
              },
            ]
          : []),
        {
          key: "remove",
          kind: "button",
          label: "Remove the cloud copy",
          destructive: true,
          disabled: cloud.pending !== null,
          onPress: () =>
            confirmDestructive({
              title: "Remove the cloud copy?",
              message: "Its address stops working. The plugin stays here.",
              confirm: "Remove",
              onConfirm: () =>
                cloud.run("remove", () =>
                  host.dispatch({
                    type: "plugins.hosted.remove",
                    pluginId,
                    idempotencyKey: mutationIdempotencyKey("plugins.hosted.remove"),
                  }),
                ),
            }),
        },
      ],
      ...(cloud.footer ? { footer: cloud.footer } : {}),
    });
  }
  return {
    sections,
    sheet: logs ? (
      <HostedLogs host={host} name={name} onClose={() => setLogs(false)} pluginId={pluginId} />
    ) : null,
  };
}

function HostedLogs(props: {
  host: HostClient;
  name: string;
  onClose: () => void;
  pluginId: string;
}) {
  const { host, pluginId } = props;
  const read = usePluginRead(
    host,
    () => host.rpc["plugins.hosted.logs"]({ pluginId }).then(unwrapRpcResult),
    `hosted-logs:${pluginId}`,
    "its logs",
    { pluginId },
  );
  const data = read.data;
  return (
    <NativeSettingsPage
      sheet={{ title: `${props.name} logs`, onClose: props.onClose }}
      sections={[
        {
          key: "logs",
          title: "",
          rows: [
            {
              key: "logs",
              kind: "text",
              label: data ? data.logs || "Nothing logged yet" : (read.error ?? "Loading logs…"),
            },
            { key: "reload", kind: "button", label: "Reload", onPress: () => void read.reload() },
          ],
          ...(data?.truncated ? { footer: { text: "Only the most recent lines are shown." } } : {}),
        },
      ]}
    />
  );
}
