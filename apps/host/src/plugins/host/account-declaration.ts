import { OpensteerError } from "@opensteer/core";
import { packageFile } from "@opensteer/plugin-engine-app-templates";
import type { AccountDeclaration, ProviderAuthMethod } from "@opensteer/plugin-framework/contract";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { oauth2, type OAuth2Config } from "apps";
import { CredentialHost } from "apps/contracts";
import { z } from "zod";

function invalid(where: string, problem: string): never {
  throw new OpensteerError({ code: "bad_request", message: `Account ${where} ${problem}` });
}

const fieldSchema = z.strictObject({
  type: z.literal("string"),
  title: z.string().optional(),
  description: z.string().optional(),
  minLength: z.int().nonnegative().optional(),
});
const objectSchema = z.strictObject({
  type: z.literal("object"),
  properties: z.record(z.string().min(1), fieldSchema),
  required: z.array(z.string()).default([]),
  additionalProperties: z.literal(true).optional(),
  $schema: z.literal("https://json-schema.org/draft/2020-12/schema").optional(),
  $defs: z.strictObject({}).optional(),
});

function fieldsSource(where: string, method: ProviderAuthMethod) {
  const oauth = method.type === "oauth2";
  const schema = oauth ? method.response : method.fields;
  if (Object.hasOwn(schema.properties ?? {}, "__proto__"))
    invalid(where, "cannot declare a field named __proto__.");
  const parsed = objectSchema.safeParse(schema);
  if (!parsed.success)
    invalid(
      where,
      "needs an object schema with string fields. Only title, description and minLength are supported on fields.",
    );
  const { properties, required } = parsed.data;
  const plain = oauth ? [] : (method.plain ?? []);
  if ([...required, ...plain].some((key) => !Object.hasOwn(properties, key)))
    invalid(where, "names an undeclared field in required or plain.");
  if (new Set(required).size !== required.length)
    invalid(where, "names a required field more than once.");
  if (oauth ? !required.includes("access_token") : !required.some((key) => !plain.includes(key)))
    invalid(
      where,
      oauth
        ? "must require access_token in its OAuth response."
        : "needs a required secret field for its token.",
    );

  // The framework emits its required array in field order. This order contributes to
  // provider identity and selects the first required secret for a multi-field token.
  const optional = Object.keys(properties)
    .filter((key) => !required.includes(key))
    .sort();
  const fields = [...required, ...optional].map((name) => {
    const { type: _type, ...options } = properties[name]!;
    const field = `string(${canonicalJson(options)})${required.includes(name) ? "" : ".optional()"}`;
    return `${JSON.stringify(name)}: ${plain.includes(name) ? `plain(${field})` : field}`;
  });
  return `object({${fields.join(", ")}})`;
}

function methodSource(where: string, method: ProviderAuthMethod) {
  const fields = fieldsSource(where, method);
  if (method.type === "secrets") {
    const { type: _type, fields: _fields, plain: _plain, label, guide, ...other } = method;
    if (Object.keys(other).length) invalid(where, "uses unsupported secrets options.");
    return `secrets({ ...${canonicalJson({ label, guide })}, fields: ${fields} })`;
  }

  const { type: _type, response: _response, clientGuide, ...config } = method;
  if (Object.hasOwn(config.authorizationParams ?? {}, "__proto__"))
    invalid(where, "cannot use __proto__ as an OAuth parameter.");
  if (clientGuide !== undefined && typeof clientGuide !== "string")
    invalid(where, "needs a string OAuth client guide.");
  // Let the pinned framework check all the OAuth forms, including reserved parameters
  // and PKCE. Its decoder drops excess keys, which would silently change the provider.
  let checked: OAuth2Config;
  try {
    checked = oauth2(config as OAuth2Config).config;
  } catch {
    invalid(
      where,
      "has an invalid OAuth declaration. Check the endpoints or discovery URL, scopes, authorization parameters and client authentication.",
    );
  }
  if (canonicalJson(checked) !== canonicalJson(config))
    invalid(where, "uses unsupported OAuth options.");
  return `oauth2({ ...${canonicalJson({ ...config, clientGuide })} as const, response: ${fields} })`;
}

/** The engine compiles these files and identifies providers just as for an authored plugin. */
export function accountDeclarationSource(description: {
  readonly accounts: readonly AccountDeclaration[];
}) {
  const scopes = { user: [] as string[], app: [] as string[] };
  const seen = new Set<string>();
  for (const slot of description.accounts) {
    const { name, owner, provider } = slot;
    const where = JSON.stringify(name);
    if (name === "__proto__") invalid(where, "cannot use this slot name.");
    if (!name || seen.has(name)) invalid(where, "needs a unique, nonempty slot name.");
    seen.add(name);
    if (!provider.hosts?.length)
      invalid(where, "must declare the hosts its credentials may reach.");
    try {
      for (const host of provider.hosts) CredentialHost.make(host);
    } catch {
      invalid(
        where,
        "has an invalid credential host. Use a lowercase hostname with no scheme or path.",
      );
    }
    const methods = Object.keys(provider.auth).sort();
    if (methods.includes("__proto__")) invalid(where, "cannot use __proto__ as a sign-in method.");
    if (!provider.name || !methods.length || methods.includes(""))
      invalid(where, "needs a named provider with at least one named sign-in method.");
    const auth = methods.map((key) => {
      const quoted = JSON.stringify(key);
      return `${quoted}: ${methodSource(`${where} method ${quoted}`, provider.auth[key]!)}`;
    });
    const options = canonicalJson({ name: provider.name, hosts: provider.hosts });
    scopes[owner].push(
      `${where}: defineProvider({ ...${options}, auth: {${auth.join(", ")}} })${slot.many ? ".many()" : ""}`,
    );
  }
  const content = `import { defineApp, defineProvider, object, oauth2, plain, router, secrets, string } from "apps";
export default defineApp(
  { user: { accounts: {${scopes.user.join(", ")}} }, app: { accounts: {${scopes.app.join(", ")}} } },
  { tools: router({}) },
);
`;
  return [packageFile("plugin-accounts"), { path: "index.ts", content }];
}
