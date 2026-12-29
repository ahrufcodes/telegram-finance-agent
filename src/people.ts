const PEOPLE_KEY = "people:learned:v1";

export type PeopleMap = Record<string, string[]>;

export const loadPeopleMap = async (kv: KVNamespace, configured = "{}"): Promise<PeopleMap> => {
  const learned = (await kv.get<PeopleMap>(PEOPLE_KEY, "json")) ?? {};
  const value: unknown = JSON.parse(configured || "{}");
  const known: PeopleMap = {};
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [name, tags] of Object.entries(value)) {
      if (Array.isArray(tags) && tags.every(tag => typeof tag === "string")) known[name] = tags;
    }
  }
  return mergePeopleMaps(known, learned);
};

export const upsertLearnedPeople = async (
  kv: KVNamespace,
  entries: Array<{ name: string; tags: string[] }>,
): Promise<void> => {
  if (entries.length === 0) {
    return;
  }

  const learned = (await kv.get<PeopleMap>(PEOPLE_KEY, "json")) ?? {};
  let changed = false;

  for (const entry of entries) {
    const name = normalizePersonName(entry.name);
    if (!name) {
      continue;
    }
    const tags = normalizeTags([name, ...entry.tags]);
    const prev = learned[name] ?? [];
    const next = [...new Set([...prev, ...tags])];
    if (next.length !== prev.length || next.some((tag, index) => tag !== prev[index])) {
      learned[name] = next;
      changed = true;
    }
  }

  if (changed) {
    await kv.put(PEOPLE_KEY, JSON.stringify(learned));
  }
};

export const mergePeopleMaps = (...maps: PeopleMap[]): PeopleMap => {
  const out: PeopleMap = {};
  for (const map of maps) {
    for (const [rawName, rawTags] of Object.entries(map)) {
      const name = normalizePersonName(rawName);
      if (!name) {
        continue;
      }
      out[name] = normalizeTags([...(out[name] ?? []), ...rawTags, name]);
    }
  }
  return out;
};

export const normalizePersonName = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9\s'-]/g, "")
    .replaceAll(/\s+/g, " ");

export const normalizeTags = (tags: string[]): string[] =>
  [
    ...new Set(
      tags
        .map((tag) => tag.trim().toLowerCase().replaceAll(/\s+/g, " "))
        .filter(Boolean),
    ),
  ];

export const formatKnownPeopleForPrompt = (people: PeopleMap): string => {
  const names = Object.keys(people).sort();
  if (names.length === 0) {
    return "(none yet)";
  }
  return names
    .map((name) => `- ${name}: ${people[name]?.join(", ") ?? name}`)
    .join("\n");
};
