import type { CompanyRefusable, CompanyState, GivenByCompany } from "@opensteer/protocol";

/*
 * What stands about a company among the person's own things. Every app loads this at once, with a
 * company or without; the company's own screens (`client/company`) are loaded when one is needed.
 */

type Named = Pick<CompanyState, "name"> | null | undefined;
interface MayBeGiven {
  readonly company?: GivenByCompany | undefined;
}

/**
 * "From Acme", the quiet label on an AI account or plugin the company gave, where a person's own
 * are listed too; null for the person's own.
 */
export const fromCompany = (by: Named, { company }: MayBeGiven): string | null =>
  company ? `From ${by?.name ?? "your company"}` : null;

/** Why a company's thing has no edit, or no edit and no remove; null for the person's own. */
export const companyKeeps = (by: Named, { company }: MayBeGiven): string | null =>
  company
    ? `${by?.name ?? "Your company"} set this up, so it can’t be changed${company.required ? " or removed" : ""} here.`
    : null;

/**
 * What the Home answers to adding one more of these, said before anybody tries; null where it may
 * be added.
 */
export const companyRefuses = (
  company: Pick<CompanyState, "limits"> | null | undefined,
  kind: CompanyRefusable,
): string | null => company?.limits.refused[kind] ?? null;
