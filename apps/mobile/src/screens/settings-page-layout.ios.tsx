import { Host, Form } from "@expo/ui/swift-ui";
import { listStyle } from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import { PillRoom } from "./settings-form-primitives.ios.js";
export function SettingsPageLayout(props: {
  readonly children: ReactNode;
  /** Presented over the pages, and over the pill with them. */
  readonly modal?: boolean;
}) {
  return (
    <Host style={{ flex: 1 }} useViewportSizeMeasurement>
      <Form modifiers={[listStyle("insetGrouped")]}>
        {props.modal ? null : <PillRoom />}
        {props.children}
      </Form>
    </Host>
  );
}
