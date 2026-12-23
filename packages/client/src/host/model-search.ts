/**
 * Ranked fuzzy search for the model picker, modeled directly on T3 Code's
 * multi-token field-weighted search ranking with favorite boost, exact-name
 * priority, and client-side release-date freshness badges.
 */

import { normalizeSearchText, scoreSearchToken } from "@opensteer/shared/searchScore";

export interface ModelPickerSearchableModel {
  readonly driverKind: string;
  readonly providerDisplayName: string;
  readonly name: string;
  readonly slug?: string | undefined;
  readonly nativeModelId?: string | undefined;
  readonly shortName?: string | undefined;
  readonly aliases?: readonly string[] | undefined;
  readonly subProvider?: string | undefined;
  readonly labLabel?: string | undefined;
  readonly accountName?: string | undefined;
  readonly whereLabel?: string | undefined;
  readonly isFavorite?: boolean | undefined;
}

const MODEL_PICKER_FAVORITE_SCORE_BOOST = 24;
const MODEL_PICKER_EXACT_NAME_SCORE = -1000;
const NEW_MODEL_WINDOW_DAYS = 7;

function normalizeModelName(name: string): string {
  return normalizeSearchText(name).replace(/\s+/gu, " ");
}

function buildModelPickerSearchText(model: ModelPickerSearchableModel): string {
  return normalizeSearchText(
    [
      model.name,
      model.shortName,
      ...(model.aliases ?? []),
      model.subProvider,
      model.labLabel,
      model.driverKind,
      model.providerDisplayName,
      model.accountName,
      model.whereLabel,
    ]
      .filter((value): value is string => typeof value === "string" && value.length > 0)
      .join(" "),
  );
}

/** Each field keeps its slot's weight even when an earlier optional field is missing. */
function getModelPickerSearchFields(
  model: ModelPickerSearchableModel,
): ReadonlyArray<readonly [string, number, boolean]> {
  const candidates: Array<readonly [string | undefined, boolean]> = [
    [model.name, true],
    [model.shortName, true],
    [model.aliases?.join(" "), false],
    [model.subProvider, true],
    [model.labLabel, true],
    [model.driverKind, true],
    [model.providerDisplayName, true],
    [model.accountName, false],
    [model.whereLabel, false],
    [buildModelPickerSearchText(model), false],
    [model.slug, false],
    [model.nativeModelId, false],
  ];
  return candidates.flatMap(([value, allowFuzzy], index) => {
    if (!value) return [];
    const normalized = normalizeSearchText(value);
    return normalized ? [[normalized, index * 10, allowFuzzy] as const] : [];
  });
}

export function scoreModelPickerSearch(
  model: ModelPickerSearchableModel,
  query: string,
): number | null {
  const tokens = normalizeSearchText(query)
    .split(/\s+/u)
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return 0;
  }

  const normalizedQuery = tokens.join(" ");
  if (
    normalizedQuery === normalizeModelName(model.name) ||
    (model.shortName && normalizedQuery === normalizeModelName(model.shortName))
  ) {
    return model.isFavorite
      ? MODEL_PICKER_EXACT_NAME_SCORE - MODEL_PICKER_FAVORITE_SCORE_BOOST
      : MODEL_PICKER_EXACT_NAME_SCORE;
  }

  const fields = getModelPickerSearchFields(model);
  let score = 0;

  for (const token of tokens) {
    let bestTokenScore: number | null = null;
    for (const [field, fieldBase, allowFuzzy] of fields) {
      const fieldScore = scoreSearchToken(field, token, fieldBase, allowFuzzy);
      if (fieldScore !== null && (bestTokenScore === null || fieldScore < bestTokenScore)) {
        bestTokenScore = fieldScore;
      }
    }
    if (bestTokenScore === null) {
      return null;
    }
    score += bestTokenScore;
  }

  return model.isFavorite ? score - MODEL_PICKER_FAVORITE_SCORE_BOOST : score;
}

export function rankModelPickerSearch<T>(
  items: readonly T[],
  query: string,
  toSearchable: (item: T) => ModelPickerSearchableModel,
): T[] {
  const ranked: Array<{
    item: T;
    score: number;
    isFavorite: boolean;
    order: number;
  }> = [];
  items.forEach((item, order) => {
    const searchable = toSearchable(item);
    const score = scoreModelPickerSearch(searchable, query);
    if (score !== null) {
      ranked.push({
        item,
        score,
        isFavorite: searchable.isFavorite === true,
        order,
      });
    }
  });
  return ranked
    .sort(
      (a, b) =>
        a.score - b.score || Number(b.isFavorite) - Number(a.isFavorite) || a.order - b.order,
    )
    .map((entry) => entry.item);
}

/**
 * Client-side "New" badge check derived from a model's ISO `releasedAt` date
 * (`YYYY-MM-DD`). Computing this on the client prevents server catalog churn.
 */
export function isModelNew(
  releasedAt: string | undefined,
  now: number = Date.now(),
  windowDays: number = NEW_MODEL_WINDOW_DAYS,
): boolean {
  if (!releasedAt) return false;
  const trimmed = releasedAt.trim();
  if (!trimmed) return false;
  const parsed = trimmed.includes("T")
    ? Date.parse(trimmed)
    : Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) return false;
  const ageMs = now - parsed;
  return ageMs >= -24 * 60 * 60_000 && ageMs <= windowDays * 24 * 60 * 60_000;
}
