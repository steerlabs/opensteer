import type { NativeSettingsSection } from "./native-settings-page.types.js";

/**
 * A section that adds one more of a kind. While the company rules that kind out
 * (`companyRefuses`) its rows are only read, with the Home's reason under them.
 */
export function addSection(
  section: NativeSettingsSection,
  refused: string | null,
): NativeSettingsSection {
  if (refused === null) return section;
  return {
    ...section,
    rows: section.rows.map((row) =>
      row.kind === "button"
        ? {
            key: row.key,
            kind: "text",
            label: row.label,
            role: "note",
            ...(row.detail ? { detail: row.detail } : {}),
          }
        : row,
    ),
    footer: { text: refused },
  };
}
