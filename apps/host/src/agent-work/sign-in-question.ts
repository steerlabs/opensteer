import {
  agentGrantAccess,
  type UserId,
  type AgentGrant,
  type AgentOperationTarget,
  refused,
  type RequestPresentation,
} from "@opensteer/core";
import {
  operationAllow,
  operationDecisionFieldId,
  operationDeny,
  type OpensteerStore,
} from "@opensteer/database";
import {
  allBrowsersAccessWarning,
  browserProfileAccessWarning,
  computerBrowsersAccessWarning,
  selectedBrowsersAccessWarning,
} from "@opensteer/protocol";
import { nameList, quotedName, quotedNames } from "@opensteer/protocol/command-review";

/** More names than this are said as their number. */
const mostNames = 8;

/**
 * Whether an agent may copy sign-ins, asked once and kept for every browser it was given: so the
 * card says all of them, with the sentence that stands where a person gives them.
 */
export async function signInQuestion(
  database: OpensteerStore["database"],
  asked: {
    /** In quotes, as a card says it. */
    readonly agent: string;
    readonly target: AgentOperationTarget;
    /** What it holds now, with the browsers of a whole computer named one by one. */
    readonly held: () => Promise<AgentGrant>;
    readonly ownerUserId: UserId;
    /** The grant as it was given. */
    readonly given: AgentGrant;
  },
): Promise<Extract<RequestPresentation, { kind: "form" }>> {
  const { agent, target, given, ownerUserId } = asked;
  const profileId = target.grant.kind === "browser-profile" ? target.grant.profileId : "";
  // Read candidates first. A browser created after the grant is read must not slip into the
  // list before the Home can tell whom it was made for, even with Everything.
  const profiles = await database
    .selectFrom("browserProfiles")
    .select(["id", "name"])
    .where("ownerId", "=", ownerUserId)
    .where("purpose", "=", "person")
    .where("archivedAt", "is", null)
    .orderBy("name")
    .execute();
  const held = await asked.held();
  const browsers = profiles.filter(
    ({ id }) => agentGrantAccess(held, { kind: "browser-profile", profileId: id }) !== null,
  );
  const browser = browsers.find(({ id }) => id === profileId);
  if (!browser) throw refused("not_found", "That item is unavailable.");
  const computers =
    given.scope === "selected" && held.scope === "selected"
      ? given.resources.flatMap((r) =>
          r.kind === "device" &&
          held.resources.some((h) => h.kind === "guest-browser" && h.deviceId === r.deviceId)
            ? [r.deviceId]
            : [],
        )
      : [];
  const ids = target.device ? [...computers, target.device.id] : computers;
  const devices = ids.length
    ? await database
        .selectFrom("devices")
        .select(["id", "name"])
        .where("id", "in", ids)
        .orderBy("name")
        .execute()
    : [];
  const device = devices.find(({ id }) => id === target.device?.id);
  const whole = devices.flatMap(({ id, name }) => (computers.includes(id) ? [name] : []));
  let from = quotedName(browser.name);
  const context = device ? `${from} · ${quotedName(device.name)}\n` : "";
  let detail = `${from}. ${browserProfileAccessWarning}`;
  if (held.scope === "everything" || whole.length || browsers.length > 1) {
    const names = browsers.map(({ name }) => name);
    const several =
      names.length > mostNames
        ? `, ${names.length} in all`
        : `: ${nameList(quotedNames(names, "browsers"))}`;
    if (held.scope === "everything") {
      from = "every browser you share";
      detail = `${from}${several}. Browsers made for other agents are left out. ${allBrowsersAccessWarning}`;
    } else {
      from = "the browsers you gave it";
      detail = [
        `${from}${several}. ${selectedBrowsersAccessWarning}`,
        ...quotedNames(whole, "computers").map(
          (name) => `On ${name}: ${computerBrowsersAccessWarning}`,
        ),
      ].join("\n");
    }
  }
  const title = `Let ${agent} copy sign-ins from ${from}?`;
  return {
    kind: "form",
    title,
    detail: `${context}${agent} wants to copy sign-ins from ${detail}`,
    detailFormat: "plain",
    fields: [
      {
        id: operationDecisionFieldId,
        prompt: title,
        choices: [
          { label: "Allow", value: operationAllow },
          { label: "Not now", value: operationDeny },
        ],
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  };
}
