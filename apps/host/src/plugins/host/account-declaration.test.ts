import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { OpensteerError } from "@opensteer/core";
import type { AccountDeclaration, ProviderAuthMethod } from "@opensteer/plugin-framework/contract";
import { createAppHandler, hostContext } from "apps/host";
import { DeclaredRequirements } from "apps/contracts";
import manifest from "apps/package.json" with { type: "json" };
import ts from "typescript-5";
import { expect, test } from "vitest";
import { accountDeclarationSource } from "./account-declaration.js";

const key = {
  type: "secrets",
  label: "Paste a key",
  guide: "From [settings](https://example.org/settings).",
  fields: {
    type: "object",
    properties: {
      account: { type: "string", title: "Account" },
      zone: { type: "string", description: "Leave empty for the default." },
      token: { type: "string", title: "API key", description: "Copy this key.", minLength: 1 },
    },
    required: ["token", "account"],
  },
  plain: ["account", "zone"],
} as const;
const oauth = {
  type: "oauth2",
  authorizationUrl: "https://login.example.org/start",
  tokenUrl: "https://login.example.org/token",
  revocationUrl: "https://login.example.org/revoke",
  scopes: ["read", "write"],
  authorizationParams: { access_type: "offline" },
  clientGuide: "Create your own client.",
  tokenEndpointAuthMethod: "client_secret_post",
  pkce: false,
  response: {
    type: "object",
    properties: { access_token: { type: "string" }, tenant: { type: "string", title: "Tenant" } },
    required: ["access_token", "tenant"],
  },
} as const;
const discovered = {
  type: "oauth2",
  discover: "https://example.org",
  authorizationServerMetadataUrl: "https://example.org/metadata",
  response: {
    type: "object",
    properties: { access_token: { type: "string" } },
    required: ["access_token"],
    additionalProperties: true,
    $defs: {},
    $schema: "https://json-schema.org/draft/2020-12/schema",
  },
} as const;
const provider = {
  name: 'Example "service"',
  hosts: ["api.example.org", "*.example.org:1234"],
  auth: { key, oauth, discovered },
  checked: true,
} as const;
const member = {
  name: 'slot-"); throw new Error(); //',
  owner: "user",
  many: true,
  provider,
} as const;
const app = { name: "shared", owner: "app", provider } as const;
const accounts = [member, app];

test("pins the Home framework and emits deterministic source independent of object key order", () => {
  const files = accountDeclarationSource({ accounts });
  expect(files.map((file) => file.path)).toEqual(["package.json", "index.ts"]);
  expect(JSON.parse(files[0]!.content)).toMatchObject({ dependencies: { apps: manifest.version } });
  expect(accountDeclarationSource({ accounts: structuredClone(accounts) })).toEqual(files);
  const reordered = { ...provider, auth: { oauth, discovered, key } };
  expect(accountDeclarationSource({ accounts: [{ ...member, provider: reordered }, app] })).toEqual(
    files,
  );
});

async function requirements(slots: AccountDeclaration[], check: boolean) {
  const directory = await mkdtemp(join(import.meta.dirname, ".declaration-"));
  try {
    for (const file of accountDeclarationSource({ accounts: slots }))
      await writeFile(join(directory, file.path), file.content);
    const path = join(directory, "index.ts");
    if (check) {
      const program = ts.createProgram([path], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
        noEmit: true,
        types: [],
      });
      const source = program.getSourceFile(path)!;
      expect(source).toBeDefined();
      const errors = [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source),
      ];
      expect(
        errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")),
      ).toEqual([]);
    }
    const plugin = await import(pathToFileURL(path).href);
    const response = await createAppHandler(plugin.default)(
      new Request("https://home.invalid", {
        method: "POST",
        body: JSON.stringify({ operation: "requirements" }),
      }),
      hostContext({ app: {} }),
    );
    const result = await response.json();
    expect(result).toMatchObject({ ok: true });
    return DeclaredRequirements.make(result.value).accounts;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("the generated module typechecks and declares both scopes and every sign-in method without a health check", async () => {
  const slots = await requirements(accounts, true);
  const many = slots.user[member.name]!;
  expect(many.cardinality).toBe("many");
  expect(many.health).toBeUndefined();
  expect(slots.app.shared).toEqual({ definition: many.definition, cardinality: "one" });
  expect(many.definition).toMatchObject({
    name: provider.name,
    hosts: [...provider.hosts].sort(),
    auth: {
      key: {
        ...key,
        fields: {
          ...key.fields,
          properties: {
            ...key.fields.properties,
            zone: { anyOf: [key.fields.properties.zone, { type: "null" }] },
          },
        },
      },
      oauth,
      discovered,
    },
  });
});

test("an empty declaration has no remaining requirements", async () => {
  expect(await requirements([], false)).toEqual({ user: {}, app: {} });
});

function refused(slots: AccountDeclaration[], message: RegExp) {
  const generate = () => accountDeclarationSource({ accounts: slots });
  expect(generate).toThrow(OpensteerError);
  expect(generate).toThrow(
    expect.objectContaining({ code: "bad_request", message: expect.stringMatching(message) }),
  );
}

test("refuses duplicate slots across scopes, missing methods and missing or invalid hosts", () => {
  refused([app, { ...app, owner: "user" }], /unique/u);
  refused([{ ...app, provider: { ...provider, auth: {} } }], /method/u);
  for (const hosts of [undefined, [], ["https://example.org/"]])
    refused([{ ...app, provider: { ...provider, hosts } }], /host/u);
});

test("refuses names that would change meaning as object literal keys", () => {
  refused([{ ...app, name: "__proto__" }], /slot name/u);
  refused([{ ...app, provider: { ...provider, auth: { ["__proto__"]: key } } }], /sign-in method/u);
  const fields = {
    ...key.fields,
    properties: { ...key.fields.properties, ["__proto__"]: { type: "string" } },
  };
  refused(
    [{ ...app, provider: { ...provider, auth: { key: { ...key, fields } } } }],
    /field named/u,
  );
  const authorizationParams = { ["__proto__"]: "offline" };
  refused(
    [{ ...app, provider: { ...provider, auth: { oauth: { ...oauth, authorizationParams } } } }],
    /parameter/u,
  );
});

const unsupported: [string, ProviderAuthMethod, RegExp][] = [
  [
    "non-string secrets",
    { ...key, fields: { ...key.fields, properties: { token: { type: "number" } } } },
    /string fields/u,
  ],
  [
    "non-string OAuth fields",
    { ...oauth, response: { ...oauth.response, properties: { access_token: { type: "object" } } } },
    /string fields/u,
  ],
  [
    "lost field constraints",
    { ...key, fields: { ...key.fields, properties: { token: { type: "string", enum: ["a"] } } } },
    /string fields/u,
  ],
  ["unknown plain fields", { ...key, plain: ["elsewhere"] }, /undeclared/u],
  [
    "unknown required fields",
    { ...key, fields: { ...key.fields, required: ["unknown"] } },
    /undeclared/u,
  ],
  [
    "duplicate required fields",
    { ...key, fields: { ...key.fields, required: ["token", "token"] } },
    /more than once/u,
  ],
  ["no required secret", { ...key, plain: ["token", "account"] }, /required secret/u],
  ["raw secrets", { ...key, raw: ["token"] }, /unsupported/u],
  ["missing access token", { ...oauth, response: key.fields }, /access_token/u],
  ["unsupported OAuth options", { ...oauth, backend: "other" }, /unsupported/u],
  ["invalid client guide", { ...oauth, clientGuide: true }, /guide/u],
  ["discovery with endpoints", { ...oauth, discover: "https://example.org" }, /invalid OAuth/u],
  ["public client without PKCE", { ...oauth, tokenEndpointAuthMethod: "none" }, /invalid OAuth/u],
  [
    "reserved OAuth parameter",
    { ...oauth, authorizationParams: { state: "bad" } },
    /invalid OAuth/u,
  ],
];
test.each(unsupported)("refuses %s at publish", (_, method, message) => {
  refused([{ ...app, provider: { ...provider, auth: { custom: method } } }], message);
});
