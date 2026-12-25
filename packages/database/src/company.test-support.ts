import { parseCompanyRules } from "@opensteer/core";
import type { Kysely } from "kysely";
import {
  Company,
  companyInForce,
  companyOf,
  wholeCompanyOf,
  type CompanyInForce,
} from "./company.js";
import type { DatabaseSchema } from "./schema.js";

/** What a Home without a company answers with. */
export function withoutCompany(): Company {
  const company = new Company();
  company.set(null);
  return company;
}
/** Says of a database that a test opens by itself that its Home has no company. */
export function ofNoCompany(database: Kysely<DatabaseSchema>): Kysely<DatabaseSchema> {
  companyOf(database).set(null);
  return database;
}

/**
 * Puts a company's rules in force on a test's Home, as the Host does once it stored them.
 * `settings` is its settings.json; null takes everything back, as when the company ends. With
 * `suspended` its folder cannot be used: null is then a Home that started like that.
 */
export function putCompanyInForce(
  database: Kysely<DatabaseSchema>,
  settings: object | null,
  given: {
    readonly files?: Readonly<Record<string, string>>;
    readonly secrets?: Readonly<Record<string, string>>;
    readonly suspended?: boolean;
    /** New work waits, for this reason. */
    readonly held?: string;
    /** The gate is closed, for this reason. */
    readonly closed?: string;
  } = {},
): CompanyInForce {
  const parsed =
    settings &&
    parseCompanyRules({
      revision: `test-${++revisions}`,
      files: { ...given.files, "settings.json": JSON.stringify(settings) },
    });
  if (parsed && !parsed.ok) throw new Error(parsed.problem);
  const next = companyInForce({
    rules: parsed ? parsed.rules : null,
    secrets: new Map(Object.entries(given.secrets ?? {})),
    suspended: given.suspended ?? false,
    held: given.closed ?? given.held ?? null,
    closed: given.closed !== undefined,
  });
  wholeCompanyOf(database).set(next);
  return next;
}
let revisions = 0;
