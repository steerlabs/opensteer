import type { ReactNode } from "react";
import { PillRoom, SettingsHost, SettingsList } from "./settings-form-primitives.android.js";
export function SettingsPageLayout(props: {
  readonly children: ReactNode;
  /** Presented over the pages, and over the pill with them. */
  readonly modal?: boolean;
}) {
  return (
    <SettingsHost>
      <SettingsList>
        {props.modal ? null : <PillRoom />}
        {props.children}
      </SettingsList>
    </SettingsHost>
  );
}
