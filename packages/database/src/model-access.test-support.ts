import { withoutCompany } from "./company.test-support.js";
import type { AllowedModels } from "@opensteer/core";
import { accountOwnerStays, sameAccountOwner, usable } from "@opensteer/core";
import type { Company } from "./company.js";
import type { HarnessInstanceRecord } from "./harness-store.js";
import type { OpensteerStore } from "./store.js";

/** The limits a stand-in store answers with, as the real one does: none, unless a test sets them. */
export function standInModelAccess(
  allowed: AllowedModels | null = null,
  company: Company = withoutCompany(),
  accounts: readonly Pick<HarnessInstanceRecord, "id" | "name" | "providedBy">[] = [],
): Pick<
  OpensteerStore,
  "accountOwnerRefusal" | "company" | "companyModelRefusal" | "getModelAccess"
> {
  const access = ({ providedBy }: Pick<HarnessInstanceRecord, "providedBy">) => ({
    account: company.account(providedBy),
    allowed,
    policy: company.policy,
  });
  return {
    accountOwnerRefusal: async (from, to) => {
      const [its, other] = [from, to].map((id) => accounts.find((account) => account.id === id));
      return company.current && its && other && !sameAccountOwner(its, other)
        ? accountOwnerStays(other, company.policy)
        : null;
    },
    company,
    getModelAccess: async () => access,
    companyModelRefusal: async (id, model) => {
      const account = accounts.find((candidate) => candidate.id === id);
      if (!company.current || !account) return null;
      const answer = usable({ ...access(account), allowed: null, model });
      return answer.ok ? null : answer.reason;
    },
  };
}
