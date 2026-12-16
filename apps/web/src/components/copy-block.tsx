import { useState } from "react";
import { copyText } from "@opensteer/shared/clipboard";

/** A value to paste somewhere else, shown whole, with its own Copy button. */
export function CopyBlock({
  className,
  label,
  onCopy,
  value,
}: {
  readonly className?: string;
  readonly label: string;
  /** Runs inside the press, before the value is copied. */
  readonly onCopy?: () => void;
  readonly value: string;
}) {
  const [result, setResult] = useState<{ value: string; copied: boolean }>();
  const copied = result?.value === value ? result.copied : undefined;
  return (
    <div className={["computers-copy-block", className].filter(Boolean).join(" ")}>
      <div>
        <strong>{label}</strong>
        <button
          className="btn btn--ghost btn--small"
          onClick={() => {
            onCopy?.();
            void copyText(value).then((copied) => setResult({ value, copied }));
          }}
          type="button"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <code>{value}</code>
      {copied === false ? (
        <small className="field__hint" role="status">
          Copy was blocked. Select the text to copy it.
        </small>
      ) : null}
    </div>
  );
}
