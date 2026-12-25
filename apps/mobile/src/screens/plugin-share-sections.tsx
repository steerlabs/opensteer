import {
  appShareView,
  mutationIdempotencyKey,
  republishApp,
  restartHostedApp,
  shareApp,
  stopSharingApp,
  unwrapRpcResult,
  type AppShareView,
  type HostClient,
} from "@opensteer/client/host";
import type { AppHostedBlocker } from "@opensteer/core";
import type { InstalledPluginView } from "@opensteer/protocol";
import * as Clipboard from "expo-clipboard";
import { useEffect, useState, type ReactNode } from "react";
import { Platform, Share } from "react-native";
import { confirmDestructive } from "./confirm.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";

type SharedPlugin = Pick<InstalledPluginView, "share" | "hosted"> & {
  readonly plugin: Pick<InstalledPluginView["plugin"], "id" | "name" | "version" | "server">;
};

/**
 * Who can open an app, as its Share sheet and its page's Sharing section both show it: Only you or
 * Anyone with the link, the link's state while it needs saying, and the link to send. With
 * `cloud`, also what runs in Opensteer's cloud: a server's restart and logs, and removing it.
 */
export function usePluginShareSections(input: {
  readonly host: HostClient;
  readonly plugin: SharedPlugin;
  readonly cloud?: boolean;
}): { readonly sections: NativeSettingsSection[]; readonly sheet: ReactNode } {
  const { host, plugin } = input;
  const { share, hosted } = plugin;
  const { id: pluginId, name } = plugin.plugin;
  const action = usePluginAction(host, `share:${pluginId}`, "change sharing", "changed");
  const cloud = usePluginAction(host, `hosted:${pluginId}`, "change the cloud copy", "changed");
  const [copied, setCopied] = useState(false);
  const [logs, setLogs] = useState(false);
  const view = appShareView(plugin);
  // The choice shows at once, until the app's next read says the same or the change fails.
  const [choosing, setChoosing] = useState<boolean | null>(null);
  const failed = action.pending === null && action.error !== null;
  useEffect(() => {
    if (choosing !== null && (view.shared === choosing || failed)) setChoosing(null);
  }, [choosing, failed, view.shared]);
  const choose = (link: boolean) => {
    setChoosing(link);
    action.run(link ? "link" : "private", () =>
      link ? shareApp(host, pluginId) : stopSharingApp(host, pluginId),
    );
  };
  const sections: NativeSettingsSection[] = [];
  if (share) {
    const shared = choosing ?? view.shared;
    const blocked = !view.shared && (view.refused !== null || view.blocker !== null);
    const busy = action.pending !== null;
    const rows: NativeSettingsRow[] = [
      {
        key: "private",
        kind: "choice",
        label: "Only you",
        detail: "Only you can open it",
        selected: !shared,
        disabled: busy,
        onPress: () => {
          if (shared) choose(false);
        },
      },
      {
        key: "link",
        kind: "choice",
        label: "Anyone with the link",
        detail: blocked
          ? (view.refused ?? blockerWords(view.blocker!))
          : "No Opensteer account needed",
        selected: shared,
        disabled: busy || blocked,
        onPress: () => {
          if (!shared) choose(true);
        },
      },
    ];
    const status = shareStatus(
      choosing === true ? "starting" : shared ? view.status : "private",
      view,
      hosted !== null && hosted.live !== null,
    );
    if (status) rows.push(status);
    if (shared && view.status === "failed" && view.failure && !view.refused && !busy) {
      const { version } = view.failure;
      rows.push({
        key: "retry",
        kind: "button",
        label: "Try again",
        symbol: "arrow.clockwise",
        onPress: () => action.run("retry", () => republishApp(host, pluginId, version)),
      });
    }
    const link = shared ? view.link : null;
    if (link)
      rows.push(
        {
          key: "send",
          kind: "button",
          label: "Send link",
          symbol: "square.and.arrow.up",
          onPress: () =>
            void Share.share(Platform.OS === "ios" ? { url: link } : { message: link }).catch(
              () => undefined,
            ),
        },
        {
          key: "copy",
          kind: "button",
          label: copied ? "Link copied" : "Copy link",
          symbol: "link",
          onPress: () =>
            void Clipboard.setStringAsync(link).then(
              () => setCopied(true),
              () => action.setError("Copy was blocked."),
            ),
        },
      );
    sections.push({
      key: "share",
      title: "Sharing",
      rows,
      ...(action.footer ? { footer: action.footer } : {}),
    });
  }
  if (hosted && input.cloud !== false) {
    const server = hosted.kind ? hosted.kind === "server" : plugin.plugin.server?.kind === "start";
    // One the Home refuses is only taken away, like one that is archived.
    const archived = hosted.status === "archived" || view.refused !== null;
    const current = hosted.releases?.current;
    const rows: NativeSettingsRow[] = [];
    if (server && current && !hosted.operation && !archived)
      rows.push({
        key: "restart",
        kind: "button",
        label: "Restart server",
        symbol: "arrow.clockwise",
        disabled: cloud.pending !== null,
        onPress: () => cloud.run("restart", () => restartHostedApp(host, pluginId, hosted)),
      });
    if (server && !archived)
      rows.push({
        key: "logs",
        kind: "button",
        label: "Show logs",
        opens: true,
        onPress: () => setLogs(true),
      });
    if (hosted.releases?.hasVolume && !hosted.persistentData)
      rows.push({
        key: "volume",
        kind: "text",
        label: "Saved data is detached. Storage charges may continue.",
      });
    rows.push({
      key: "remove",
      kind: "button",
      label: "Remove the cloud copy",
      destructive: true,
      disabled: cloud.pending !== null,
      onPress: () =>
        confirmDestructive({
          title: "Remove the cloud copy?",
          message:
            "Its links stop working and all saved cloud data is deleted. The plugin stays here.",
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
    });
    sections.push({
      key: "hosted",
      title: "Cloud copy",
      rows,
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

/** The link's state, only while there is something to say. */
function shareStatus(
  status: AppShareView["status"],
  view: AppShareView,
  live: boolean,
): NativeSettingsRow | null {
  switch (status) {
    case "private":
      return null;
    case "live":
      return { key: "status", kind: "status", tone: "good", label: "Live" };
    case "updating":
      return {
        key: "status",
        kind: "status",
        tone: "attention",
        label: "Updating to the latest version…",
      };
    case "failed":
      return view.failure
        ? {
            key: "status",
            kind: "status",
            tone: "bad",
            label: live ? `Version ${view.failure.version} didn't publish` : "Didn't publish",
            detail: view.failure.message,
          }
        : null;
    default:
      return {
        key: "status",
        kind: "status",
        tone: "attention",
        label: "Getting your link ready…",
      };
  }
}

function blockerWords(blocker: AppHostedBlocker): string {
  return blocker === "signed-out" ? "Sign in to share" : "Not available right now";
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
