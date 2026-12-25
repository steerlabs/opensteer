import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { NullableTimestamp, Timestamp } from "../database/schema.js";

/** One company: the SSO plugin reads this row as its provider (`company-sign-in.ts`). */
export interface CompanyTable {
  /** `company.<key>`: also the sign-in's provider ID, so no key can pass for Google or Apple. */
  id: string;
  name: string;
  issuer: string;
  /** The plugin's OIDC configuration as JSON, its client secret sealed. */
  oidcConfig: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** One email domain, which only one company can hold. */
export interface CompanyDomainTable {
  /** The domain itself, under the name Better Auth gives every table's key. */
  id: string;
  companyId: string;
  /** What the domain's TXT record must say. */
  token: string;
  /** Set while the last DNS check found the record; without it the domain signs nobody in. */
  provenAt: NullableTimestamp;
}

/** The operator lets a company's provider open one Account by its email, once. */
export interface CompanyAllowanceTable {
  /** The Account. */
  id: ControlPlaneAccountId;
  companyId: string;
  expiresAt: Timestamp;
  /** Set by the sign-in that used it. */
  usedAt: NullableTimestamp;
}
