import type { HostClient } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { HostPage } from "./host-page.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsPageProps } from "./native-settings-page.types.js";
import { SearchPageGate } from "./search-page-gate.js";

/** `HostPage` for a native settings page. */
export function HostSettingsPage({
  deploymentId,
  host,
  read,
  ...page
}: NativeSettingsPageProps & {
  readonly deploymentId: string;
  readonly host: HostClient;
  readonly read: boolean;
}): ReactNode {
  return (
    <HostPage
      deploymentId={deploymentId}
      gate={page.search ? <SearchPageGate deploymentId={deploymentId} /> : null}
      host={host}
      loading={<NativeSettingsPage {...page} sections={loading} />}
      read={read}
    >
      <NativeSettingsPage {...page} />
    </HostPage>
  );
}

const loading: NativeSettingsPageProps["sections"] = [
  {
    key: "loading",
    title: "",
    rows: [0, 1, 2].map((index) => ({
      key: String(index),
      kind: "placeholder",
      label: "Loading",
    })),
  },
];
