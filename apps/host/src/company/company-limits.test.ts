import {
  companyPolicy,
  parseCompanyRules,
  type CompanyOnly,
  type ThreadAccessMode,
} from "@opensteer/core";
import { companyInForce } from "@opensteer/database";
import { commandTable, type CommandType } from "@opensteer/protocol/command-table";
import { describe, expect, it } from "vitest";
import {
  accountGone,
  assertCommandWithinCompany,
  limitsInWords,
  refusedByCompany,
} from "./company-limits.js";

const policy = (access: ThreadAccessMode | null, ...only: CompanyOnly[]) =>
  companyPolicy({ limits: { access, companyOnly: only } }, "Acme");

/** A command of a type, as far as what it adds is read from it. */
const asked = (type: CommandType, more: object = {}) =>
  ({
    type,
    decision: { kind: "allow" },
    setting: { kind: "opensteer" },
    target: { kind: "phone" },
    ...more,
  }) as never;

describe("what a command may add", () => {
  const refused = (...only: CompanyOnly[]) =>
    (Object.keys(commandTable) as CommandType[]).filter((type) => {
      try {
        assertCommandWithinCompany(policy(null, ...only), asked(type));
        return false;
      } catch (error) {
        expect(error).toMatchObject({ code: "forbidden", message: "Not allowed by Acme." });
        return true;
      }
    });

  it("is refused for the kinds the company keeps to its own, and nothing else is", () => {
    expect(refused()).toEqual([]);
    // Plugins have their own door. What is left is a tool added to a person's own engine.
    expect(refused("plugins")).toEqual(["harness.mcpServer.signIn"]);
    expect(refused("accounts").toSorted()).toEqual([
      "harness.authentication.begin",
      "harness.authentication.browse",
      "harness.authentication.submit",
      "harness.create",
    ]);
    expect(refused("agents").toSorted()).toEqual([
      "channel.chat.create",
      "channel.connection.computer.create",
      "channel.connection.create",
      "connection.authorize",
      "connection.intent.create",
      "connection.token.create",
    ]);
    expect(refused("computers").toSorted()).toEqual([
      "device.exit.enable",
      "runner.enrollment.createLocal",
      "runner.enrollment.createPhone",
    ]);
  });

  it("lets no Cloud Browser out through a computer of the person's while only the company's count", () => {
    const setTo = (kind: "device" | "opensteer") => () =>
      assertCommandWithinCompany(
        policy(null, "computers"),
        asked("browser.exit.set", { setting: { kind } }),
      );
    expect(setTo("device")).toThrow("Not allowed by Acme.");
    // Turning it back is always possible.
    expect(setTo("opensteer")).not.toThrow();
  });

  it("takes no phone's screen that is new here, and one of a phone it has", () => {
    const attach = (kind: "new" | "phone" | "existing") => () =>
      assertCommandWithinCompany(
        policy(null, "computers"),
        asked("iphone.screen.attach", { target: { kind } }),
      );
    expect(attach("new")).toThrow("Not allowed by Acme.");
    expect(attach("phone")).not.toThrow();
    expect(attach("existing")).not.toThrow();
  });

  it("lets the person turn off a server of their engine, and no other on, beside its plugins", () => {
    const turn = (enabled: boolean) => () =>
      assertCommandWithinCompany(
        policy(null, "plugins"),
        asked("harness.mcpServer.set", { enabled }),
      );
    expect(turn(true)).toThrow("Not allowed by Acme.");
    expect(turn(false)).not.toThrow();
  });

  it("lets the person turn an agent away while none may connect", () => {
    const decide = (kind: "allow" | "deny") => () =>
      assertCommandWithinCompany(
        policy(null, "agents"),
        asked("connection.authorize", { decision: { kind } }),
      );
    expect(decide("allow")).toThrow("Not allowed by Acme.");
    expect(decide("deny")).not.toThrow();
  });

  it("asks nothing without a company", () => {
    for (const type of Object.keys(commandTable) as CommandType[])
      expect(() => assertCommandWithinCompany(null, asked(type))).not.toThrow();
  });
});

describe("what the apps are told is refused", () => {
  const no = "Not allowed by Acme.";
  it("is said in finished sentences, one for each limit there is", () => {
    expect(limitsInWords(null, true)).toEqual([]);
    // Full access is what agents have without a company.
    expect(limitsInWords(policy("full-access"), true)).toEqual([]);
    expect(
      limitsInWords(policy("auto", "computers", "agents", "plugins", "accounts"), true),
    ).toEqual([
      "Agents get “Auto” access at most.",
      "Only AI accounts from Acme can be used.",
      "Only plugins from Acme can be used.",
      "Agents from outside Opensteer can’t connect.",
      "Other computers and phones can’t be added.",
    ]);
    // A Home in the cloud lets the person's phone in: there is no other way to it.
    expect(limitsInWords(policy(null, "computers"), false)).toEqual([
      "Other computers can’t be added.",
    ]);
  });

  it("has a reason for each kind, and phones only where the person has the Home at hand", () => {
    expect(refusedByCompany(null, true)).toEqual({});
    expect(refusedByCompany(policy("auto"), true)).toEqual({});
    expect(refusedByCompany(policy(null, "accounts", "plugins", "agents"), true)).toEqual({
      accounts: no,
      plugins: no,
      agents: no,
    });
    expect(refusedByCompany(policy(null, "computers"), true)).toEqual({
      computers: no,
      phones: no,
    });
    expect(refusedByCompany(policy(null, "computers"), false)).toEqual({ computers: no });
  });
});

it("tells a task why its account is gone, and to choose where only the person can", () => {
  const told = (settings: object | null, when: "running" | "waiting" = "running") => {
    const parsed =
      settings &&
      parseCompanyRules({ revision: "1", files: { "settings.json": JSON.stringify(settings) } });
    if (parsed && !parsed.ok) throw new Error(parsed.problem);
    return accountGone(
      { driverKind: "codex", providedBy: "ai" },
      parsed && companyInForce({ rules: parsed.rules }),
      when,
    );
  };
  const ai = { name: "Acme AI", source: "anthropic", secret: "acme-ai" };
  expect(told({ name: "Acme", accounts: { ai: { ...ai, engine: "claude" } } })).toBe(
    "Acme AI now uses Claude Code instead of Codex. Choose a model for this task to go on.",
  );
  // Taken back once and there again, it is another account to the task.
  expect(told({ name: "Acme", accounts: { ai: { ...ai, engine: "codex" } } })).toBe(
    "Acme AI was set up again. Choose a model for this task to go on.",
  );
  // It stands in the chat for good, also once the company gives one again.
  expect(told({ name: "Acme" })).toBe("Acme took this AI account back while the task was running.");
  expect(told(null, "waiting")).toBe(
    "Your company took this AI account back before the task could start.",
  );
});
