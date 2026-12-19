import { HarnessAccentColorSchema, type HarnessAccentColor } from "@opensteer/core";

const colorName = (color: HarnessAccentColor) =>
  `${color[0]!.toLocaleUpperCase()}${color.slice(1)}`;

/** The color that tells two accounts of one engine apart. Pressing the chosen one clears it. */
export function AccentColorPicker({
  disabled = false,
  onChange,
  value,
}: {
  readonly disabled?: boolean;
  readonly onChange: (color: HarnessAccentColor | null) => void;
  readonly value: HarnessAccentColor | null;
}) {
  return (
    <div aria-label="Color" className="accent-swatches" role="group">
      {HarnessAccentColorSchema.options.map((color) => (
        <button
          aria-label={colorName(color)}
          aria-pressed={color === value}
          className="accent-swatch"
          data-accent={color}
          disabled={disabled}
          key={color}
          onClick={() => onChange(color === value ? null : color)}
          title={colorName(color)}
          type="button"
        />
      ))}
    </div>
  );
}

/** An account's color where it is listed; an account with none keeps the column empty. */
export function AccentDot({ color }: { readonly color: HarnessAccentColor | null | undefined }) {
  return <span aria-hidden className="accent-dot" data-accent={color ?? undefined} />;
}
