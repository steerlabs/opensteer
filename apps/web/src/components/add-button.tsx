import { companyRefuses } from "@opensteer/client/host";
import type { CompanyRefusable } from "@opensteer/protocol";
import { useId, type ComponentProps } from "react";
import { useOptionalShell } from "./app-shell.js";

/**
 * The button that adds one more of a kind. While the company rules that kind out it is off, with
 * the Home's reason under it: nobody starts what is refused.
 */
export function AddButton({
  className = "",
  kind,
  ...button
}: ComponentProps<"button"> & { readonly kind: CompanyRefusable }) {
  const refused = companyRefuses(useOptionalShell()?.snapshot.company, kind);
  const reasonId = useId();
  if (!refused) return <button className={className} type="button" {...button} />;
  return (
    <span className="add-button">
      <button
        {...button}
        aria-describedby={reasonId}
        className={className.replace(" btn--primary", "")}
        disabled
        type="button"
      />
      <span className="add-button__refused" id={reasonId}>
        {refused}
      </span>
    </span>
  );
}
