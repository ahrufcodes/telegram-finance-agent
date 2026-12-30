import { normalizePersonName, normalizeTags, type PeopleMap } from "./people";
import type { ParsedItem } from "./types";

// The model identifies the category and recipient for each item independently.
// A known name in the enclosing message (or on a shop sign) is not a recipient.
export function enrichTags(item: Pick<ParsedItem, "tags" | "recipient">, people: PeopleMap, receipt = false): string[] {
  const person = !receipt && item.recipient ? normalizePersonName(item.recipient) : "";
  const tags = normalizeTags(item.tags).filter(tag =>
    !tag.startsWith("person:") && (receipt || (tag !== person && !Object.hasOwn(people, tag))),
  );
  if (!person) return tags;

  const hints = Object.hasOwn(people, person) ? people[person]! : [];
  return normalizeTags([...tags, "person:" + person, ...hints.filter(tag => tag !== person && !tag.startsWith("person:"))]);
}
