import { createId, everythingAgentGrant } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { requestToolNames, toolsFor } from "../index.js";
import { access_request, accessRequestCall } from "./access.js";

const accessMode = "full-access";

describe("access_request", () => {
  it("is the one ask for Runs, Trigger occurrences and watches, never connections, as a durable Request (T5 / Y9)", () => {
    expect(toolsFor({ kind: "run", accessMode })).toContain(access_request);
    expect(toolsFor({ kind: "program", program: { kind: "trigger" }, accessMode })).toContain(
      access_request,
    );
    expect(toolsFor({ kind: "program", program: { kind: "watch" }, accessMode })).toContain(
      access_request,
    );
    expect(toolsFor({ kind: "connection", accessMode })).not.toContain(access_request);
    expect(requestToolNames).toContain("access_request");
  });

  it("widens, so work in a selected grant's lineage is not offered it", () => {
    const selected = { scope: "selected", tasks: true, resources: [] } as const;
    expect(toolsFor({ kind: "run", accessMode, grant: selected })).not.toContain(access_request);
    expect(toolsFor({ kind: "run", accessMode, grant: everythingAgentGrant })).toContain(
      access_request,
    );
  });

  it("takes each kind of ask in its own exact shape", () => {
    const computerId = createId("runner");
    const reason = "Read the task's project";
    for (const ask of [
      { kind: "computer", computerId, access: "full_disk_access" },
      { kind: "app", app: "Notes", access: "read-write" },
      { kind: "app", computerId, app: "com.apple.Notes", access: "read" },
      { kind: "phone", computerId, access: "read-write" },
      { kind: "data-app", dataApp: "calendar", access: "read" },
      { kind: "plugin-account", pluginId: "gmail", requirement: "google", scope: "user" },
      { kind: "browser-profile" },
      { kind: "browser-profile", name: "Work" },
    ] as const) {
      const input = { ask, reason };
      expect(access_request.input.parse(input)).toEqual(input);
      // The call a refusal names parses as the tool's own input once the reason is written.
      expect(accessRequestCall(ask)).toBe(
        `access_request ${JSON.stringify({ ask, reason: "<why you need it>" })}`,
      );
    }
  });

  it("refuses an ask that mixes kinds or names nothing to ask for", () => {
    const computerId = createId("runner");
    const reason = "Read the task's project";
    for (const ask of [
      { kind: "computer", computerId, access: "full_disk_access", allowForTask: true },
      { kind: "app", computerId, access: "read" },
      { kind: "app", app: "Notes", dataApp: "calendar", access: "read" },
      { kind: "phone", access: "read" },
      { kind: "data-app", access: "read" },
      { kind: "browser-profile", profileId: createId("browserProfile"), name: "Work" },
      { kind: "saved-login", site: "https://example.com" },
    ])
      expect(access_request.input.safeParse({ ask, reason }).success, JSON.stringify(ask)).toBe(
        false,
      );
    expect(
      access_request.input.safeParse({ ask: { kind: "phone", computerId, access: "read" } })
        .success,
    ).toBe(false);
  });
});
