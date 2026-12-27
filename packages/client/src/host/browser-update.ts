import { clientScopeKey } from "../connections/connection-controller.js";
import { hostedPlaces } from "./browser-controller.js";
import type { BrowserProfileSummary, HostClient } from "./client.js";
import { hostedBrowserHome } from "./hosted-browser-home.js";

type Outcome = "none" | "busy" | "opened" | "unknown";

/** A refused copy can involve two cloud browsers. Only the Home knows which one refused. */
export async function updateAfterCopyRefusal(
  client: HostClient,
  from: string,
  target: Pick<BrowserProfileSummary, "name" | "id">,
  reason: string | undefined,
  signal: AbortSignal,
) {
  const id =
    reason === "cloud-browser-outdated-source"
      ? from
      : reason === "cloud-browser-outdated-target"
        ? target.id
        : undefined;
  if (!id) return;
  const placement = () =>
    hostedPlaces(client.getSnapshot().browserPlacements).find(
      (p) => p.profileId === id && !p.missing,
    )?.browserId;
  const browserId = placement();
  const name =
    id === target.id
      ? target.name
      : client.getSnapshot().browserProfiles.find((p) => p.id === id)?.name;
  const login = () => clientScopeKey(client.connection.getSnapshot().scope);
  const scope = login();
  if (!scope || !browserId || !name) return;
  const home = hostedBrowserHome(client);
  const current = () => !signal.aborted && scope === login() && browserId === placement();
  const ask = async (update: string) => {
    if (!current()) return "none";
    const answer = await home.open({ browserId, watch: false, update }, signal);
    if (!current() || !("waiting" in answer) || answer.waiting !== "update") return;
    return answer.update;
  };
  const offer = await ask("check").catch(() => undefined);
  if (!offer || !/^[a-f0-9]{32}$/.test(offer)) return;
  const confirm = async (): Promise<Outcome> => {
    let status = await ask(offer);
    // Only follow a known acceptance. Reading progress cannot close another run.
    for (let i = 0; status === "pending" && i < 60; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, 1000));
      status = await ask("follow");
    }
    return status === "opened" || status === "busy" || status === "none" ? status : "unknown";
  };
  let pending: Promise<Outcome> | undefined;
  return { name, reopen: () => (pending ??= confirm().catch(() => "unknown" as const)) };
}
