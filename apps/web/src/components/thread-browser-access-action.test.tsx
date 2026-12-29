import {
  browserAccessChoices,
  browserAccessInitialSelection,
  type BrowserAccessChoices,
  type BrowserAccessSelection,
  type BrowserProfileSummary,
  type HostSnapshot,
} from "@opensteer/client/host";
import { createId } from "@opensteer/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BrowserAccessBody } from "./thread-browser-access-action.js";

const personalId = createId("browserProfile");
const workId = createId("browserProfile");
const profiles: BrowserProfileSummary[] = [
  { homeRunnerId: null, id: personalId, name: "Personal" },
  { homeRunnerId: null, id: workId, name: "Work" },
];
const snapshot = { browserProfiles: profiles } as Pick<HostSnapshot, "browserProfiles">;
const choices = browserAccessChoices(snapshot);

function render(
  choices: BrowserAccessChoices,
  selection: BrowserAccessSelection | null,
  name = selection?.kind === "new" ? "Portal" : "",
): string {
  return renderToStaticMarkup(
    <BrowserAccessBody
      choices={choices}
      name={name}
      onChangeName={vi.fn()}
      onDecline={vi.fn()}
      onGrant={vi.fn()}
      onSelect={vi.fn()}
      pending={false}
      selection={selection}
    />,
  );
}

describe("browserAccessInitialSelection", () => {
  it("pre-selects the suggested profile only when the owner still has it", () => {
    expect(
      browserAccessInitialSelection({ kind: "existing", profileId: workId }, profiles),
    ).toEqual({ kind: "existing", profileId: workId });
    expect(
      browserAccessInitialSelection(
        { kind: "existing", profileId: createId("browserProfile") },
        profiles,
      ),
    ).toBeNull();
  });

  it("pre-selects a new profile for a new suggestion and nothing for user choice", () => {
    expect(
      browserAccessInitialSelection({ kind: "new", suggestedName: "Portal" }, profiles),
    ).toEqual({ kind: "new" });
    expect(browserAccessInitialSelection({ kind: "user_choice" }, profiles)).toBeNull();
  });
});

describe("BrowserAccessBody", () => {
  it("waits for a profile choice when the agent suggests none", () => {
    const markup = render(
      choices,
      browserAccessInitialSelection({ kind: "user_choice" }, profiles),
    );

    expect(markup).not.toContain('checked=""');
    expect(markup).not.toContain(">Name<");
    expect(markup).toContain('disabled="" type="button">Use for this task');
  });

  it("explains only the selected browser choice", () => {
    const existing = render(choices, { kind: "existing", profileId: personalId });
    expect(existing).toContain(">Use for this task<");
    expect(existing).not.toContain("every browser profile");
    expect(existing).toContain(
      "Your agent keeps its current access. It can use and copy every sign-in in this browser.",
    );
    const warning = "It can use and copy every sign-in in this browser.";
    const fresh = render(choices, { kind: "new" });
    expect(fresh).toContain(">Create profile<");
    expect(fresh).toContain(
      "This profile starts signed out and stays in your list until you remove it.",
    );
    expect(fresh).not.toContain("every browser profile");
    expect(fresh).not.toContain(warning);
    expect(render(choices, null)).not.toContain(warning);
  });

  it("suggests only names the owner has not used, and marks the one chosen", () => {
    expect(choices.nameSuggestions).toEqual(["Finance", "Shopping"]);
    const markup = render(choices, { kind: "new" }, "Finance");
    expect(markup).toContain('aria-pressed="true" class="chip chip--accent"');
    expect(markup).toContain(">Shopping<");
    expect(markup).not.toContain(">Personal</button>");
  });
});
