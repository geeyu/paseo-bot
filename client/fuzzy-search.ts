import Fuse from "fuse.js";

export interface SearchableOption {
  value: string;
  label: string;
  description?: string;
  badge?: string;
  group?: string;
  keywords?: string;
}

/** Weighted fuzzy search powered by `fuse.js` (same engine used across Paseo plugins). */
export function createOptionSearch<T extends SearchableOption>(options: readonly T[]): (query: string) => readonly T[] {
  const fuse = new Fuse(options as T[], {
    keys: [
      { name: "label", weight: 2.0 },
      { name: "badge", weight: 1.2 },
      { name: "description", weight: 0.9 },
      { name: "keywords", weight: 0.8 },
      { name: "value", weight: 0.6 },
    ],
    threshold: 0.38,
    ignoreLocation: true,
    minMatchCharLength: 1,
  });
  return (rawQuery: string) => {
    const query = rawQuery.trim();
    if (!query) return options;
    return fuse.search(query).map((hit) => hit.item);
  };
}
