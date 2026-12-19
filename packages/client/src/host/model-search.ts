/**
 * Ranked fuzzy search for the model picker, modeled directly on T3 Code's
 * multi-token field-weighted search ranking with favorite boost, exact-name
 * priority, and client-side release-date freshness badges.
 */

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

/** Model names and typed queries can mix precomposed and decomposed accents. */
export function normalizeModelSearchText(value: string): string {
  return value.trim().toLowerCase().normalize("NFC");
}

function scoreSubsequenceMatch(value: string, query: string): number | null {
  if (!query) return 0;

  let queryIndex = 0;
  let queryCodePoint = query.codePointAt(0);
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let gapPenalty = 0;

  for (let valueIndex = 0, valueStep = 1; valueIndex < value.length; valueIndex += valueStep) {
    const valueCodePoint = value.codePointAt(valueIndex)!;
    valueStep = valueCodePoint > 0xffff ? 2 : 1;
    if (valueCodePoint !== queryCodePoint) {
      continue;
    }

    if (firstMatchIndex === -1) {
      firstMatchIndex = valueIndex;
    }
    if (previousMatchIndex !== -1) {
      gapPenalty += valueIndex - previousMatchIndex - 1;
    }

    previousMatchIndex = valueIndex + valueStep - 1;
    queryIndex += valueStep;
    if (queryIndex === query.length) {
      const spanPenalty = previousMatchIndex - firstMatchIndex + 1 - query.length;
      return gapPenalty * 3 + spanPenalty;
    }
    queryCodePoint = query.codePointAt(queryIndex);
  }

  return null;
}

function findBoundaryMatchIndex(
  value: string,
  query: string,
  boundaryMarkers: readonly string[] = [" ", "-", "_", "/", "."],
): number | null {
  let bestIndex: number | null = null;
  for (const marker of boundaryMarkers) {
    const index = value.indexOf(`${marker}${query}`);
    if (index === -1) continue;
    const matchIndex = index + marker.length;
    if (bestIndex === null || matchIndex < bestIndex) {
      bestIndex = matchIndex;
    }
  }
  return bestIndex;
}

function scoreModelPickerSearchToken(
  field: string,
  token: string,
  fieldBase: number,
  allowFuzzy: boolean,
): number | null {
  if (!field || !token) return null;
  if (field === token) return fieldBase;
  if (field.startsWith(token)) return fieldBase + 2;
  if (findBoundaryMatchIndex(field, token) !== null) return fieldBase + 4;
  if (field.includes(token)) return fieldBase + 6;
  if (allowFuzzy && token.length >= 3) {
    const fuzzy = scoreSubsequenceMatch(field, token);
    if (fuzzy !== null) return fieldBase + 100 + fuzzy;
  }
  return null;
}

function normalizeModelName(name: string): string {
  return normalizeModelSearchText(name).replace(/\s+/gu, " ");
}

function buildModelPickerSearchText(model: ModelPickerSearchableModel): string {
  return normalizeModelSearchText(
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
    const normalized = normalizeModelSearchText(value);
    return normalized ? [[normalized, index * 10, allowFuzzy] as const] : [];
  });
}

export function scoreModelPickerSearch(
  model: ModelPickerSearchableModel,
  query: string,
): number | null {
  const tokens = normalizeModelSearchText(query)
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
      const fieldScore = scoreModelPickerSearchToken(field, token, fieldBase, allowFuzzy);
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
