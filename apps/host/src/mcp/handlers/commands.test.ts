import { describe, expect, it } from "vitest";
import { commandInputSchemas } from "./commands.js";

describe("a command's input schema (AD8)", () => {
  it("never shows a value only the person types, nested ones included", () => {
    for (const [type, secret] of [
      ["plugin.oauthApp.save", "clientSecret"],
      ["plugin.authorization.begin", "clientSecret"],
      ["plugins.webhook.setup.complete", "secret"],
    ] as const) {
      const text = JSON.stringify(commandInputSchemas(type));
      expect(text, type).not.toContain(`"${secret}"`);
      expect(text, type).not.toContain("idempotencyKey");
    }
  });

  it("shows trigger.secrets.set's set map only when allowedSecretPaths includes it (S1/S2)", () => {
    const asking = JSON.stringify(commandInputSchemas("trigger.secrets.set", []));
    const runnable = JSON.stringify(commandInputSchemas("trigger.secrets.set", ["set"]));
    const nonAgentSet = JSON.stringify(
      commandInputSchemas("plugins.server.secrets.set", ["secrets"]),
    );
    expect(asking).not.toContain('"set"');
    expect(asking).toContain('"names"');
    expect(asking).toContain('"remove"');
    expect(runnable).toContain('"set"');
    expect(runnable).toContain('"remove"');
    expect(nonAgentSet).not.toContain('"secrets"');
  });
});
