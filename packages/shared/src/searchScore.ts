/** Text as it is searched: names and typed queries can mix precomposed and decomposed accents. */
export function normalizeSearchText(value: string): string {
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

/** Lower is better: the whole field, its start, the start of a word in it, inside a word, loosely. */
export function scoreSearchToken(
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
