import { lazy, Suspense, type ComponentProps } from "react";
import { Dialog } from "../dialog.js";

// Only setting up an Android screen by cable needs the USB and ADB clients.
const AddPhoneDialog = lazy(async () => ({
  default: (await import("./add-phone-dialog.js")).AddPhoneDialog,
}));

export function AndroidScreenSetup(props: ComponentProps<typeof AddPhoneDialog>) {
  return (
    <Suspense
      fallback={
        <Dialog onClose={props.onClose} title="Set up screen control">
          <p role="status">Loading setup…</p>
        </Dialog>
      }
    >
      <AddPhoneDialog {...props} />
    </Suspense>
  );
}
