import { OpensteerError } from "@opensteer/core";
import { expect, test } from "vitest";
import {
  checkHostDescription,
  hostDescriptionProblem,
  type DescribedPlugin,
} from "./host-description.js";

type Setting = DescribedPlugin["settings"][number];
const setting = (name: string, kind: Setting["kind"], value: string | null): Setting =>
  ({ name, kind, label: null, description: null, default: value }) as Setting;

const plain: DescribedPlugin = {
  accounts: [{ name: "bank", provider: { name: "Bank", hosts: ["api.bank.example"] } }],
  settings: [setting("REGION", "text", "eu"), setting("SIGNING_KEY", "generated", null)],
  publicPaths: [],
};

test("a description within the Home's limits passes, generated settings included", () => {
  expect(hostDescriptionProblem(plain)).toBeNull();
  expect(() => checkHostDescription(plain)).not.toThrow();
});

test("a provider without hosts is refused", () => {
  expect(
    hostDescriptionProblem({
      ...plain,
      accounts: [...plain.accounts, { name: "mail", provider: { name: "Mail", hosts: [] } }],
    }),
  ).toBe('Account "mail" must declare the hosts its credentials may be sent to.');
});

test.each(["text", "secret"] as const)(
  "a required %s setting without a default is refused",
  (kind) => {
    expect(
      hostDescriptionProblem({
        ...plain,
        settings: [...plain.settings, setting("TOKEN", kind, null)],
      }),
    ).toBe(
      'Setting "TOKEN" needs a default: setting values cannot be entered for this plugin format yet.',
    );
  },
);

test("public paths are refused: the Home cannot route inbound webhooks to this format", () => {
  expect(hostDescriptionProblem({ ...plain, publicPaths: ["/hook", "/github"] })).toBe(
    'Public paths ("/hook", "/github") are not supported in this plugin format yet, so it cannot receive inbound webhooks. Remove them from Access.declare.',
  );
});

test("the refusal is a bad request naming the problem", () => {
  const refused = (() => {
    try {
      checkHostDescription({ ...plain, publicPaths: ["/p"] });
    } catch (error) {
      return error;
    }
    throw new Error("Expected a refusal");
  })();
  expect(refused).toBeInstanceOf(OpensteerError);
  expect(refused).toMatchObject({ code: "bad_request" });
  expect((refused as Error).message).toContain("cannot receive inbound webhooks");
});
