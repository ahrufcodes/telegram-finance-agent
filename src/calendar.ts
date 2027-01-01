import { AsyncLocalStorage } from "node:async_hooks";
import zones from "cldr-core/supplemental/windowsZones.json";
import type { Trip } from "./types";

export const homeZone = "Africa/Kigali";
const current = new AsyncLocalStorage<{ zone: string; at: number }>();
export const localZone = () => current.getStore()?.zone ?? homeZone;
export const localNow = () => current.getStore()?.at ?? Date.now();
export const zoneLabel = (zone = localZone()) => zone.split("/").at(-1)!.replaceAll("_", " ");
const key = (s: string) => s.normalize("NFKC").toLowerCase().replaceAll("_", " ").trim();

// Resolve existing destination names using CLDR, including trips saved before
// timezone support. A currency alone cannot identify a place or a time zone.
let locations: Map<string, Set<string>> | undefined;
function locationZones() {
  if (locations) return locations;
  const index = new Map<string, Set<string>>();
  const add = (name: string, zone: string) => {
    const id = key(name);
    if (!index.has(id)) index.set(id, new Set());
    index.get(id)!.add(zone);
  };
  const names = ["en", "ar"].map((locale) => new Intl.DisplayNames([locale], { type: "region" }));
  for (const {
    mapZone: { _territory: code, _type },
  } of zones.supplemental.windowsZones.mapTimezones) {
    if (!/^[A-Z]{2}$/.test(code) || code === "ZZ") continue;
    for (const zone of _type.split(" ")) {
      for (const name of names) add(name.of(code) ?? code, zone);
      add(zoneLabel(zone), zone);
      add(zone, zone);
    }
  }
  locations = index;
  return index;
}

export function tripZone(name: string) {
  const possible = locationZones().get(key(name));
  if (possible?.size !== 1) return homeZone;
  const zone = [...possible][0]!;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return homeZone;
  }
}

// Reminder sorting can resolve the same time zone many times per alarm.
const formats = new Map<string, { date: Intl.DateTimeFormat; time: Intl.DateTimeFormat }>();
function formatters(timeZone: string) {
  let pair = formats.get(timeZone);
  if (!pair) {
    pair = {
      date: new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }),
      time: new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    };
    formats.set(timeZone, pair);
  }
  return pair;
}
export const calendarDate = (at: number, timeZone: string) => formatters(timeZone).date.format(at);
export const todayLocal = () => calendarDate(localNow(), localZone());
export function localStamp(at: number, timeZone = localZone()) {
  const { date, time } = formatters(timeZone);
  return date.format(at) + " " + time.format(at);
}

// Keep one calendar for a whole turn, even if transcription or OCR crosses
// midnight. An overlapping request in another ledger has its own context.
export function withCalendar<T>(trips: Trip[], work: () => T, at = Date.now()): T {
  const home = calendarDate(at, homeZone);
  let zone = homeZone;
  for (const trip of trips) {
    // Skip old trips without doing any location lookups.
    if (
      Date.parse(home) < Date.parse(trip.from) - 2 * 86400000 ||
      Date.parse(home) > Date.parse(trip.to) + 2 * 86400000
    )
      continue;
    const destination = tripZone(trip.name);
    const day = calendarDate(at, destination);
    if (trip.from <= day && day <= trip.to) {
      zone = destination;
      break;
    }
    // Do not reactivate a just-ended trip during the difference in offsets.
    if (trip.from <= home && home <= trip.to) zone = destination;
  }
  return current.run({ zone, at }, work);
}

// Convert local wall time to an alarm instant. Choose the first occurrence
// in a fall-back fold. Spring-forward gaps advance by the size of the gap.
export function wallTime(date: string, time: string, zone: string) {
  const target = Date.parse(date + "T" + time + ":00Z");
  const local = (at: number) => Date.parse(localStamp(at, zone).replace(" ", "T") + ":00Z");
  const offsets = [target - 86400000, target + 86400000].map((at) => local(at) - at);
  const candidates = offsets.map((offset) => target - offset);
  return Math.min(...candidates.filter((at) => local(at) >= target));
}
