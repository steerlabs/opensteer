import { MockHostClient } from "@opensteer/client/mock";
import { UserIdSchema } from "@opensteer/core";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "../../app.js";
import { AppRoutes } from "../../app-routes.js";
import { initializeBrowserMessageOutbox } from "../../host/message-outbox.js";
import { BrowserAccount } from "../browser-account.js";
import { useSignOutRequest } from "../places/place-account.js";
import { PopUpProvider } from "../pop-up.js";

function Account() {
  const signOut = useSignOutRequest();
  return (
    <button disabled={!signOut} onClick={signOut ?? undefined}>
      Account
    </button>
  );
}

/** The browser's account dialog and Home, with the person chosen by the test Home. */
async function openHome() {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const second = document.body.dataset.person === "second";
  if (second) {
    const state = client.getSnapshot();
    const user = {
      ...state.user!,
      id: UserIdSchema.parse("usr_0192f4a1-0000-4000-8000-000000000002"),
      email: "second@example.test",
    };
    const next = { ...state, user };
    Object.defineProperty(client, "getSnapshot", { value: () => next });
  }
  initializeBrowserMessageOutbox(client);
  const root = createRoot(document.getElementById("root")!);
  if (document.body.dataset.lifecycle) {
    if (document.body.dataset.person === "ended") await client.rpc["auth.signOut"]({});
    if (document.body.dataset.lifecycle === "sleep") {
      document.addEventListener("session-checked", () => void client.rpc["auth.signOut"]({}), {
        once: true,
      });
    }
    root.render(<App hostClient={client} />);
    return;
  }
  root.render(
    <BrowserAccount hostClient={client} leaving={<p>Leaving</p>}>
      <Account />
      <PopUpProvider>
        <BrowserRouter>
          <AppRoutes hostClient={client} />
        </BrowserRouter>
      </PopUpProvider>
    </BrowserAccount>,
  );
}

void openHome();
