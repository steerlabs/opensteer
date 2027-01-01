import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { describe, expect, it } from "vitest";
import { commandInputSchemas, compactCommandInput } from "../command-input.js";

describe("a command's input schema (AD8)", () => {
  it("keeps the parser's constraints on every command variant except opaque ID patterns", () => {
    for (const type of Object.keys(commandTable) as CommandType[])
      for (const selected of [false, true])
        for (const schema of commandInputSchemas(type, [], selected)) {
          const expected = JSON.stringify(schema, (key, value) => {
            if (key === "$schema") return undefined;
            if (key === "pattern" && /^\^[a-z]+_\[0-9a-f-?\]\{(?:8|36)\}/u.test(value))
              return undefined;
            return value;
          });
          expect(compactCommandInput(schema), type).toEqual(JSON.parse(expected));
        }
  });

  it("lists the same narrow proposal and account scope the command parser accepts", () => {
    const [attach] = commandInputSchemas("iphone.screen.attach");
    expect(attach).toMatchObject({
      properties: {
        driverRunnerId: expect.anything(),
        target: { properties: { kind: { const: "existing" }, deviceId: expect.anything() } },
      },
    });
    expect(JSON.stringify(attach)).not.toMatch(/identityHash|expectedGeneration|idempotencyKey/u);
  });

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
