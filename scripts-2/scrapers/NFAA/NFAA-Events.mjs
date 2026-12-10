import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyFlag, clean, makeSlug, prepareVenues, stableNumber, stateCode, writeGroups, writeReviewReport, writeShoots, writeVenues } from "./NFAA-utils.mjs";
import { fetchNfaaClubs } from "./NFAA-ClubsShops.mjs";
import { fetchNfaaRanges } from "./NFAA-Ranges.mjs";
import { geocodeShootLocations } from "../../location-utils.mjs";
import { structuralId, structuralShootId, structuralVenueId, sourceAssociationShootId, assignMultiLocationIds } from "../../insert-only.mjs";
import { localDateOnly } from "../../shoot-expiration.mjs";
import { moveInvalidCandidatesToReview, moveInvalidGroupsToReview, validateV2Candidate } from "../../candidate-validator.mjs";
import { processShootCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://nfaausa.com/events/find-an-event";
const SOURCE_NAME = "NFAA Find an Event Calendar";
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const identityTitle = value => clean(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function canonicalNfaaOrganizerId(hostName) {
  return /^(?:NFAA|National Field Archery Association)$/i.test(clean(hostName)) ? "NFAA" : null;
}

export function verifyNfaaDestinationEvidence({ sourceUrl, sourceId, calendarTitle, detailTitle }) {
  let url;
  try { url = new URL(sourceUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "nfaausa.com" || !sourceId
      || !detailTitle || identityTitle(calendarTitle) !== identityTitle(detailTitle)) return null;
  return {
    officialDetailVerified: true,
    officialEventId: String(sourceId),
    officialSourceUrl: url.toString(),
  };
}

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Remove only a complete, explicitly labeled sentence that exactly repeats a
 * validated structured Shoot value. Narrative clauses and unsupported details
 * are deliberately left intact.
 */
export function cleanNfaaDescriptionRedundancy(description, candidate = {}) {
  if (typeof description !== "string" || !description.trim()) return description ?? null;
  const redundantStatements = [];
  const addStatements = (labels, values) => {
    for (const value of values) {
      for (const label of labels) redundantStatements.push(`${label}\\s*:\\s*${escapeRegExp(value.trim())}`);
    }
  };

  if (Array.isArray(candidate.shootType) && candidate.shootType.length && candidate.shootType.every(value => typeof value === "string" && value.trim())) {
    addStatements(["Shoot type", "Discipline"], candidate.shootType);
  }
  if (Array.isArray(candidate.shootFormat) && candidate.shootFormat.length && candidate.shootFormat.every(value => typeof value === "string" && value.trim())) {
    addStatements(["Shoot format", "Format"], candidate.shootFormat);
  }
  if (typeof candidate.entryFee === "string" && candidate.entryFee.trim()) {
    addStatements(["Entry fee"], [candidate.entryFee]);
  }
  if (typeof candidate.registrationUrl === "string" && candidate.registrationUrl.trim()) {
    try {
      const url = new URL(candidate.registrationUrl);
      if (url.protocol === "https:" && !url.username && !url.password) {
        addStatements(["Registration", "Registration URL"], [url.toString()]);
      }
    } catch {}
  }

  let cleaned = description;
  for (const statement of redundantStatements) {
    const pattern = new RegExp(`(^|[.!?]\\s+)${statement}[.!?](?=\\s|$)`, "gi");
    cleaned = cleaned.replace(pattern, "$1");
  }
  return cleaned.replace(/\s{2,}/g, " ").trim() || null;
}

function cleanValidatedNfaaDescriptions(records, scheduleClausesBySourceId = new Map()) {
  for (const candidate of records) {
    if (!candidate || validateV2Candidate(candidate, "Shoot").length) continue;
    const original = candidate.description;
    let cleaned = cleanNfaaDescriptionRedundancy(original, candidate);
    if (Array.isArray(candidate.schedule) && candidate.schedule.length) {
      const sourceId = String(candidate.source?.externalId || "");
      cleaned = cleanNfaaDescriptionSchedule(cleaned, candidate.schedule, scheduleClausesBySourceId.get(sourceId) || []);
    }
    if (cleaned === original) continue;
    if (cleaned) candidate.description = cleaned;
    else delete candidate.description;
    if (validateV2Candidate(candidate, "Shoot").length) {
      if (original == null) delete candidate.description;
      else candidate.description = original;
    }
  }
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SCHEDULE_TIME_SOURCE = String.raw`\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)`;

function parseNfaaScheduleTime(value) {
  const match = value.trim().match(/^(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)$/i);
  if (!match) return null;
  let hour = Number(match[1]);
  if (hour < 1 || hour > 12) return null;
  const meridiem = match[3].toLowerCase().replaceAll(".", "");
  if (meridiem === "am") hour = hour === 12 ? 0 : hour;
  else hour = hour === 12 ? 12 : hour + 12;
  return `${String(hour).padStart(2, "0")}:${match[2] || "00"}`;
}

function parseNfaaTimeList(value) {
  const regex = new RegExp(SCHEDULE_TIME_SOURCE, "gi");
  const matches = [...value.matchAll(regex)];
  if (!matches.length) return null;
  const residue = value.replace(regex, "").replace(/\b(?:and|or)\b/gi, "").replace(/[,&/\s]/g, "");
  if (residue) return null;
  const times = matches.map(match => parseNfaaScheduleTime(match[0]));
  return times.every(Boolean) ? { times, alternative: /\b(?:and\/or|or)\b/i.test(value) } : null;
}

function datesForNfaaWeekday(weekday, startDate, endDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || "")) return [];
  const effectiveEnd = /^\d{4}-\d{2}-\d{2}$/.test(endDate || "") ? endDate : startDate;
  if (effectiveEnd < startDate) return [];
  const dates = [];
  for (let cursor = new Date(`${startDate}T00:00:00.000Z`), limit = new Date(`${effectiveEnd}T00:00:00.000Z`); cursor <= limit; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    if (WEEKDAYS[cursor.getUTCDay()].toLowerCase() === weekday.toLowerCase()) dates.push(cursor.toISOString().slice(0, 10));
    if (dates.length > 2) return dates;
  }
  return dates;
}

function resolveNfaaMonthDay(monthName, dayValue, yearValue, { date, endDate } = {}) {
  const month = MONTHS[monthName.slice(0, 3).toLowerCase()];
  const day = Number(dayValue);
  if (!month || day < 1 || day > 31) return null;
  const valid = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
  if (yearValue) {
    const value = `${yearValue}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return valid(value) ? value : null;
  }
  if (valid(date || "") && valid(endDate || "") && endDate >= date) {
    const matches = [];
    for (let cursor = new Date(`${date}T00:00:00.000Z`), limit = new Date(`${endDate}T00:00:00.000Z`); cursor <= limit; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      if (cursor.getUTCMonth() + 1 === month && cursor.getUTCDate() === day) matches.push(cursor.toISOString().slice(0, 10));
    }
    return matches.length === 1 ? matches[0] : null;
  }
  if (valid(date || "")) {
    const value = `${date.slice(0, 4)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return valid(value) && value >= date ? value : null;
  }
  return null;
}

/** Parse only explicit NFAA schedule wording; unparsed text remains description. */
export function extractNfaaSchedule(description, eventDates = {}) {
  if (typeof description !== "string" || !description) return { schedule: [], representedClauses: [] };
  const schedule = [];
  const representedClauses = [];
  const push = (entry, clause) => {
    if (!entry.startTime && !entry.endTime) return false;
    schedule.push(entry);
    if (clause) representedClauses.push(clause);
    return true;
  };

  const lineRegex = new RegExp(`Shooting line times are ([^.]+)\\.`, "gi");
  for (const match of description.matchAll(lineRegex)) {
    const body = match[1].trim();
    const weekdayRegex = new RegExp(`\\b(${WEEKDAYS.join("|")})\\s*\\(([^()]*)\\)`, "gi");
    const weekdayGroups = [...body.matchAll(weekdayRegex)];
    let parsed = [];
    if (weekdayGroups.length) {
      const residue = body.replace(weekdayRegex, "").replace(/\b(?:and|or)\b/gi, "").replace(/[,&/\s]/g, "");
      if (residue) continue;
      for (const group of weekdayGroups) {
        const dates = datesForNfaaWeekday(group[1], eventDates.date, eventDates.endDate);
        const parsedTimes = parseNfaaTimeList(group[2]);
        if (dates.length !== 1 || !parsedTimes) { parsed = []; break; }
        parsedTimes.times.forEach((time, index) => parsed.push({
          date: dates[0],
          label: parsedTimes.alternative
            ? `Shooting Line (alternative session ${index + 1} of ${parsedTimes.times.length})`
            : parsedTimes.times.length > 1 ? `Shooting Line (line ${index + 1} of ${parsedTimes.times.length})` : "Shooting Line",
          startTime: time,
        }));
      }
    } else {
      const explicit = body.match(new RegExp(`^(${SCHEDULE_TIME_SOURCE})\\s+on\\s+(.+)$`, "i"));
      if (!explicit) continue;
      const weekdayRegex = new RegExp(`\\b(${WEEKDAYS.join("|")})\\b`, "gi");
      const weekdayParts = [...explicit[2].matchAll(weekdayRegex)];
      if (weekdayParts.length) {
        const residue = explicit[2].replace(weekdayRegex, "").replace(/\b(?:and\/or|and|or)\b/gi, "").replace(/[,&/\s]/g, "");
        const time = parseNfaaScheduleTime(explicit[1]);
        if (residue || !time) continue;
        const alternative = /\band\/or\b/i.test(explicit[2]);
        for (const part of weekdayParts) {
          const dates = datesForNfaaWeekday(part[1], eventDates.date, eventDates.endDate);
          if (dates.length !== 1) { parsed = []; break; }
          parsed.push({
            date: dates[0],
            label: alternative ? `Shooting Line (alternative: ${explicit[2].trim()})` : `Shooting Line (${part[1]})`,
            startTime: time,
          });
        }
        if (parsed.length) {
          schedule.push(...parsed);
          representedClauses.push(match[0]);
        }
        continue;
      }
      const dateRegex = /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,?\s+(\d{4}))?/gi;
      const dateParts = [...explicit[2].matchAll(dateRegex)];
      const residue = explicit[2].replace(dateRegex, "").replace(/\b(?:and\/or|and|or)\b/gi, "").replace(/[,&/\s]/g, "");
      const time = parseNfaaScheduleTime(explicit[1]);
      if (!dateParts.length || residue || !time) continue;
      const alternative = /\band\/or\b/i.test(explicit[2]);
      for (const part of dateParts) {
        const resolvedDate = resolveNfaaMonthDay(part[1], part[2], part[3], eventDates);
        const sourceDate = `${part[1]} ${part[2]}${part[3] ? `, ${part[3]}` : ""}`;
        parsed.push({
          ...(resolvedDate ? { date: resolvedDate } : {}),
          label: alternative ? `Shooting Line (alternative: ${explicit[2].trim()})` : `Shooting Line (${sourceDate})`,
          startTime: time,
        });
      }
    }
    if (parsed.length) {
      schedule.push(...parsed);
      representedClauses.push(match[0]);
    }
  }

  const doorsRegex = new RegExp(`((?:The\\s+)?doors\\s+(?:will\\s+)?open(?:s)?\\s+at\\s+(${SCHEDULE_TIME_SOURCE})([^.]*))\\.`, "gi");
  for (const match of description.matchAll(doorsRegex)) {
    const suffix = match[3].trim();
    let qualifier = "";
    if (/^for\s+warm\s*[- ]?up\s+and\s+check\s*[- ]?in$/i.test(suffix)) qualifier = " (warm-up and check-in)";
    else if (/^both days$/i.test(suffix)) qualifier = " (both days)";
    else if (suffix) continue;
    const startTime = parseNfaaScheduleTime(match[2]);
    if (!startTime) continue;
    let dates = [];
    if (/^both days$/i.test(suffix) && /^\d{4}-\d{2}-\d{2}$/.test(eventDates.date || "") && /^\d{4}-\d{2}-\d{2}$/.test(eventDates.endDate || "")) {
      const from = new Date(`${eventDates.date}T00:00:00.000Z`);
      const to = new Date(`${eventDates.endDate}T00:00:00.000Z`);
      if (Math.round((to - from) / 86400000) === 1) dates = [eventDates.date, eventDates.endDate];
    }
    if (dates.length) dates.forEach(date => schedule.push({ date, label: `Doors Open${qualifier}`, startTime }));
    else schedule.push({ label: `Doors Open${qualifier}`, startTime });
    if (!suffix || qualifier) representedClauses.push(match[0]);
  }

  const practiceRegex = new RegExp(`((?:New targets will go up|Targets go up) at (${SCHEDULE_TIME_SOURCE}) for the archers'? first official practice end)\\.`, "gi");
  for (const match of description.matchAll(practiceRegex)) {
    const startTime = parseNfaaScheduleTime(match[2]);
    if (startTime) {
      schedule.push({ label: "Targets Set for First Official Practice End", startTime });
      representedClauses.push(match[0]);
    }
  }

  return { schedule, representedClauses: [...new Set(representedClauses)] };
}

export function cleanNfaaDescriptionSchedule(description, schedule, representedClauses = []) {
  if (typeof description !== "string" || !Array.isArray(schedule) || !schedule.length) return description ?? null;
  const validDate = value => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  const validTime = value => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
  const complete = schedule.every(entry => entry && typeof entry === "object" && typeof entry.label === "string" && entry.label.trim()
    && (entry.date == null || validDate(entry.date))
    && (entry.startTime == null || validTime(entry.startTime))
    && (entry.endTime == null || validTime(entry.endTime))
    && (validTime(entry.startTime) || validTime(entry.endTime)));
  if (!complete) return description;
  let cleaned = description;
  for (const clause of representedClauses) if (clause) cleaned = cleaned.replace(clause, " ");
  return clean(cleaned) || null;
}

function parseDate(value) {
  const match = clean(value).match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/);
  if (!match) return null;
  const month = MONTHS[match[1].slice(0, 3).toLowerCase()];
  if (!month) return null;
  return `${match[3]}-${String(month).padStart(2, "0")}-${String(Number(match[2])).padStart(2, "0")}`;
}

function parseCalendarText(value) {
  const text = clean(value);
  const match = text.match(/^([A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\s*[-–]\s*([A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\s+(.+)$/);
  if (!match) return null;
  const date = parseDate(match[1]);
  const endDate = parseDate(match[2]);
  if (!date || !endDate || endDate < date) return null;
  return { date, endDate, eventTitle: clean(match[3]).replace(/\s*,\s*$/, ""), city: null, state: null };
}

export function parseNfaaEventDetails(html, eventDates = {}) {
  const $ = cheerio.load(html);
  $("script,style,noscript").remove();
  const body = clean($("body").text());
  const between = (label, nextLabel) => {
    const expression = new RegExp(`${label}\\s*:?\\s*(.*?)\\s*${nextLabel}`, "i");
    return clean(body.match(expression)?.[1]).replace(/^[:|]+\s*/, "").replace(/\s*[|]+\s*$/, "") || null;
  };
  const hostName = between("Host Name", "Address");
  const rawAddress = between("Address", "Primary Contact Phone");
  const aboutHeading = $("h2").filter((_, element) => clean($(element).text()).toLowerCase() === "about the event").first();
  const description = aboutHeading.length
    ? aboutHeading.nextUntil("h2").filter("p").map((_, element) => clean($(element).text())).get().filter(Boolean).join(" ") || null
    : null;
  const scheduleExtraction = extractNfaaSchedule(description, eventDates);
  const titleEvidence = clean($("h1").first().text()).split(/\s+-\s+/)[0];
  const sourceEvidence = `${titleEvidence} ${description || ""}`;
  const shootType = [];
  if (/\b3d\b/i.test(sourceEvidence)) shootType.push("3D");
  if (/\bfield\s+(?:archery|round|shoot|tournament)\b/i.test(sourceEvidence)) shootType.push("Field");
  if (/\bindoor\b/i.test(sourceEvidence) && /\b(?:target|300 round|blue and white|blue\/white)\b/i.test(sourceEvidence)) shootType.push("Indoor Target");
  if (/\boutdoor target\b/i.test(sourceEvidence)) shootType.push("Outdoor Target");
  const shootFormat = [];
  if (/\bNFAA\s+300\s+(?:blue\s*(?:\/|and)\s*white\s+)?rounds?\b/i.test(sourceEvidence)) shootFormat.push("NFAA 300 Round");
  if (/\bVegas\s+Round\b/i.test(sourceEvidence)) shootFormat.push("Vegas Round");
  const feeMatch = sourceEvidence.match(/\bEntry Fee\s*:\s*([^\n|.;]+(?:\.[0-9]{2})?)/i);
  const entryFee = feeMatch ? clean(feeMatch[1]) : null;
  const registrationLink = $("body").find("a").filter((_, element) => /^(enter now|register now|registration)$/i.test(clean($(element).text()))).first();
  const registrationHref = registrationLink.attr("href") || null;
  let registrationUrl = null;
  try {
    if (!registrationHref) throw new Error("No registration URL");
    const resolved = new URL(registrationHref, "https://nfaausa.com");
    if (resolved.protocol === "https:" && !resolved.hostname.endsWith("nfaausa.com")) registrationUrl = resolved.toString();
    else if (resolved.protocol === "https:") registrationUrl = resolved.toString();
  } catch {}
  const locationHeading = $("h2").filter((_, element) => clean($(element).text()).toLowerCase() === "event location").first();
  const locationSection = locationHeading.closest(".eventInfo");
  const mapSrc = locationSection.find(".mapHolderNew iframe[src]").first().attr("src") || null;
  const mapCoordinates = parseNfaaEventMapCoordinates(mapSrc);
  let eventLocation = null;
  if (rawAddress) {
    const parts = rawAddress.split(",").map(clean).filter(Boolean);
    const zip = parts.at(-1)?.match(/\b\d{5}(?:-\d{4})?\b/)?.[0] || null;
    const countryIsPresent = /^(United States(?: of America)?|USA)$/i.test(parts.at(-2) || "");
    const stateIndex = parts.length - (countryIsPresent ? 3 : 2);
    const state = stateCode(parts[stateIndex]);
    const city = state ? parts[stateIndex - 1] : null;
    if (state && city) {
      const firstPartIsSiteName = parts.length > (countryIsPresent ? 5 : 4) && !/^\s*(?:\d|P\.?\s*O\.?\s*Box\b)/i.test(parts[0]);
      const siteName = firstPartIsSiteName ? parts[0] : null;
      const streetEnd = stateIndex - 1;
      eventLocation = {
        name: siteName,
        address: parts.slice(firstPartIsSiteName ? 1 : 0, streetEnd).join(", ") || null,
        city, state, zip,
        lat: mapCoordinates?.lat ?? null,
        lng: mapCoordinates?.lng ?? null,
      };
    }
  }
  return { eventTitle: clean($("h1").first().text()) || null, hostName, rawAddress, eventLocation, mapCoordinates, description, shootType, shootFormat, entryFee, registrationUrl, schedule: scheduleExtraction.schedule, scheduleDescriptionSegments: scheduleExtraction.representedClauses, body };
}

export function parseNfaaEventMapCoordinates(mapSrc) {
  if (typeof mapSrc !== "string" || !mapSrc.trim()) return null;
  try {
    const url = new URL(mapSrc);
    if (!["www.google.com", "maps.google.com"].includes(url.hostname.toLowerCase())
        || !url.pathname.startsWith("/maps/embed/")) return null;
    const query = url.searchParams.get("q") || "";
    let match = query.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/);
    if (!match) match = decodeURIComponent(url.href).match(/!3d(-?\d{1,2}(?:\.\d+)?)!4d(-?\d{1,3}(?:\.\d+)?)/);
    if (!match) return null;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    return { lat, lng };
  } catch {
    return null;
  }
}

function normalizeOrganizationName(value) {
  return clean(value).toLowerCase()
    .replace(/\band\b/g, "&")
    .replace(/\b(bow)\s+(hunters?)\b/g, "$1$2")
    .replace(/\b(incorporated|inc|llc|ltd|limited|club|shop)\b\.?$/i, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "");
}

function stripDirectoryQualifier(value) {
  return clean(value).replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+-\s+(?:CA|NV)\s*$/i, "");
}

function findDirectoryVenue(name, venues, eventLocation) {
  if (!name) return null;
  const normalized = normalizeOrganizationName(name);
  const exact = venues.filter((venue) => normalizeOrganizationName(venue.vname) === normalized);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1 && eventLocation) {
    const located = exact.filter((venue) => venue.location?.city?.toLowerCase() === eventLocation.city?.toLowerCase() && venue.location?.state === eventLocation.state);
    if (located.length === 1) return located[0];
  }
  const base = normalizeOrganizationName(stripDirectoryQualifier(name));
  const qualified = venues.filter((venue) => normalizeOrganizationName(stripDirectoryQualifier(venue.vname)) === base);
  if (qualified.length === 1) return qualified[0];
  if (qualified.length > 1 && eventLocation) {
    const located = qualified.filter((venue) => venue.location?.city?.toLowerCase() === eventLocation.city?.toLowerCase() && venue.location?.state === eventLocation.state);
    if (located.length === 1) return located[0];
  }
  return null;
}

function getTitleVenue(title) {
  const pieces = clean(title).split(/\s+-\s+/);
  return pieces.length > 1 ? pieces.at(-1) : null;
}

function getShootTitle(title) {
  const value = clean(title);
  const separator = value.lastIndexOf(" - ");
  if (separator < 1) return value;
  const eventName = clean(value.slice(0, separator));
  // NFAA sectional listings append the local host after this known event title.
  if (/sectionals\s+(?:&\s*national series\s*)?20\d{2}$/i.test(eventName)) return eventName;
  return value;
}

function buildGroup(groupId, groupName, groupType, externalId, ownerAssociationId = "NFAA") {
  return { groupId, groupName, groupType, ownerAssociationId, description: null, source: { name: SOURCE_NAME, url: SOURCE_URL, externalId } };
}

function isOrganizationHost(value) {
  return /^(?:NFAA|National Field Archery Association)$/i.test(clean(value)) ||
    /\b(archery|archer|archers|association|foundation|bowmen|bowhunters|shooters|outdoors|bucks|sportsmen|club)\b/i.test(clean(value));
}

function makeHostVenue(record, name = record.hostName) {
  const isNfaa = /^(?:NFAA|National Field Archery Association)$/i.test(clean(name));
  const venueName = isNfaa ? "National Field Archery Association" : clean(name);
  return {
    venueId: record.eventLocation?.city && record.eventLocation?.state ? structuralVenueId(venueName, record.eventLocation.city, record.eventLocation.state) : null,
    vname: venueName,
    isClaimed: false,
    accOwner: "",
    location: record.eventLocation?.city && record.eventLocation?.state ? { address: null, city: record.eventLocation.city, state: record.eventLocation.state, zip: null, lat: record.eventLocation.lat ?? null, lng: record.eventLocation.lng ?? null } : null,
    contact: { phone: null, email: null, website: null, socials: [] },
    sanctioningAssociationIds: ["NFAA"],
    rangeType: [],
    source: { name: SOURCE_NAME, url: record.sourceUrl, externalId: record.sourceId },
  };
}

export async function fetchNfaaCalendarHtml({ get = axios.get } = {}) {
  const requestOptions = {
    timeout: 30000,
    headers: { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)", Referer: SOURCE_URL },
  };
  const initial = await get(SOURCE_URL, requestOptions);
  const initialHtml = String(initial.data ?? "");
  const $initial = cheerio.load(initialHtml);
  const value = selector => {
    const selected = $initial(selector).val();
    return selected == null ? "" : String(selected);
  };
  const filters = {
    level: value("#level") || "0",
    category: value("#category") || "0",
    distance: value("#distance") || "0",
    zipcode: value("#zipcode"),
    keyword: value("#keyword"),
    run: "true",
  };
  if (!filters.zipcode) filters.distance = "0";

  const pages = [initialHtml];
  let pageHtml = initialHtml;
  const requestedPages = new Set();
  for (let count = 0; count < 50; count++) {
    const $page = cheerio.load(pageHtml);
    const loadMore = $page(".loadMoreEvents").first();
    if (!loadMore.length) return pages.join("\n");

    const page = loadMore.attr("data-page");
    if (!page || requestedPages.has(page)) {
      throw new Error("NFAA calendar returned a missing or repeated Load More page number");
    }
    requestedPages.add(page);
    const url = new URL("/php/ajax/filterCompetitions.php", SOURCE_URL);
    for (const [key, entry] of Object.entries({ ...filters, page })) url.searchParams.set(key, entry);
    const response = await get(url.toString(), requestOptions);
    pageHtml = String(response.data ?? "");
    if (!pageHtml.trim()) throw new Error(`NFAA calendar page ${page} returned an empty response`);
    pages.push(pageHtml);

    // The site's Load More handler reads the next button from the second AJAX
    // fragment after splitting the response on this delimiter.
    const fragments = pageHtml.split("~~~~~");
    pageHtml = fragments.length > 1 ? fragments.slice(1).join("~~~~~") : pageHtml;
  }
  throw new Error("NFAA calendar exceeded the 50-page safety limit");
}

export function normalizeNfaaCalendar(html, { now = new Date() } = {}) {
  const $ = cheerio.load(html);
  const candidates = [];
  const reviewRecords = [];
  const discardedRecords = [];
  const seen = new Set();
  $("a[href]").each((index, element) => {
    const anchor = $(element);
    const raw = clean(anchor.text());
    if (!/^[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}\s*[-–]/.test(raw)) return;
    const href = anchor.attr("href");
    const eventUrl = href ? new URL(href, SOURCE_URL).toString() : SOURCE_URL;
    const sourceId = (eventUrl.match(/(?:event|event-detail|calendar)[^0-9]*(\d{3,})/i) || [])[1] || null;
    if (seen.has(eventUrl)) return;
    seen.add(eventUrl);
    const parsed = parseCalendarText(raw);
    if (!parsed) {
      reviewRecords.push({ status: "needs_review", sourceUrl: eventUrl, sourceId, raw, reasons: ["Calendar listing has a missing or invalid date range"], normalizedCandidate: { isVerified: false, shootId: null, sname: "", venueId: null, date: null, endDate: null, isDestination: false, eventLocation: null, group: null, sanctioningAssociationIds: ["NFAA"], source: { name: SOURCE_NAME, url: eventUrl, externalId: sourceId, relatedUrls: [SOURCE_URL], lastSeenAt: now } } });
      return;
    }
    if (!parsed.eventTitle) {
      discardedRecords.push({ status: "discarded", sourceUrl: eventUrl, sourceId, raw, reasons: ["Calendar listing is missing an event title"] });
      return;
    }
    const reasons = ["Calendar listing does not establish a canonical organizing Venue; confirm the event host before import"];
    if (!parsed.city || !parsed.state) reasons.push("Calendar listing does not provide a reliably parsed physical event city and state");
    const venueName = getTitleVenue(parsed.eventTitle);
    const normalizedCandidate = {
      isVerified: false, shootId: null, sname: parsed.eventTitle, venueId: null,
      isLeague: false,
      date: parsed.date, endDate: parsed.endDate,
      isDestination: false,
      eventLocation: parsed.city && parsed.state ? { name: null, address: parsed.eventLocation?.address || null, city: parsed.city, state: parsed.state, zip: null, lat: null, lng: null } : null,
      group: /Indoor Sectionals\s*&\s*National Series 2027/i.test(parsed.eventTitle)
        ? { groupId: "nfaa-indoor-national-series-2027", groupName: "NFAA Indoor National Series 2027", groupType: "series", ownerAssociationId: "NFAA" }
        : null,
      // Official NFAA calendar inclusion establishes this Shoot relationship only.
      sanctioningAssociationIds: ["NFAA"],
      source: { name: SOURCE_NAME, url: eventUrl, externalId: sourceId ? String(sourceId) : null, relatedUrls: [SOURCE_URL], lastSeenAt: now },
    };
    candidates.push({ status: "needs_review", sourceUrl: eventUrl, sourceId, raw, reasons, normalizedCandidate });
  });
  return { candidates, reviewRecords, discardedRecords };
}

export async function scrapeNfaaEvents({
  apply = applyFlag(),
  skipUncachedGeocoding = process.env.NFAA_PREVIEW_SKIP_UNCACHED_GEOCODING === "1",
} = {}) {
  if (apply && skipUncachedGeocoding) throw new Error("NFAA_PREVIEW_SKIP_UNCACHED_GEOCODING is preview-only and cannot be used with --apply");
  const calendarHtml = await fetchNfaaCalendarHtml();
  const { candidates, reviewRecords: calendarReviewRecords, discardedRecords } = normalizeNfaaCalendar(calendarHtml);
  const today = localDateOnly();
  const limit = Math.max(1, Number.parseInt(process.env.NFAA_V2_PREVIEW_LIMIT || "100", 10) || 100);
  const activeCandidates = candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) >= today);
  const active = activeCandidates.slice(0, limit);
  const truncated = activeCandidates.length > limit ? activeCandidates.length - limit : 0;
  const expired = candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) < today).map((record) => ({ ...record, status: "discarded", reasons: ["Event has ended"] }));
  const [clubs, ranges] = await Promise.all([fetchNfaaClubs(), fetchNfaaRanges()]);
  const directoryById = new Map();
  for (const venue of [...clubs.venues, ...ranges.venues]) {
    const previous = directoryById.get(venue.venueId);
    directoryById.set(venue.venueId, previous
      ? { ...venue, ...previous, rangeType: [...new Set([...(previous.rangeType || []), ...(venue.rangeType || [])])] }
      : venue);
  }
  const directoryVenues = [...directoryById.values()];
  const reviewRecords = [...calendarReviewRecords];
  const validRecords = [];
  const venueRecords = [];
  const groups = new Map();
  const programListings = [];
  const mergedRecords = [];
  const coordinateEvidenceBySourceId = new Map();
  const scheduleClausesBySourceId = new Map();
  let detailCursor = 0;
  let detailCompleted = 0;
  const detailWorkers = Array.from({ length: Math.min(3, active.length) }, async () => {
    while (detailCursor < active.length) {
      const record = active[detailCursor++];
      try {
        const detail = await axios.get(record.sourceUrl, { timeout: 20000, headers: { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" } });
        const details = parseNfaaEventDetails(detail.data, {
          date: record.normalizedCandidate.date,
          endDate: record.normalizedCandidate.endDate,
        });
        const calendarTitle = record.normalizedCandidate.sname;
        if (details.eventTitle) record.normalizedCandidate.sname = details.eventTitle;
        if (details.eventLocation) {
          record.normalizedCandidate.eventLocation = details.eventLocation;
        } else if (details.mapCoordinates && record.normalizedCandidate.eventLocation) {
          record.normalizedCandidate.eventLocation = {
            ...record.normalizedCandidate.eventLocation,
            ...details.mapCoordinates,
          };
        }
        record.normalizedCandidate.source.relatedUrls = [SOURCE_URL, record.sourceUrl];
        for (const field of ["description", "shootType", "shootFormat", "entryFee", "registrationUrl"]) {
          if (details[field] != null && (!Array.isArray(details[field]) || details[field].length)) record.normalizedCandidate[field] = details[field];
        }
        if (details.schedule.length) record.normalizedCandidate.schedule = details.schedule;
        if (details.scheduleDescriptionSegments.length) scheduleClausesBySourceId.set(String(record.sourceId), details.scheduleDescriptionSegments);
        record.hostName = details.hostName;
        record.rawEventAddress = details.rawAddress;
        record.details = details;
        coordinateEvidenceBySourceId.set(String(record.sourceId), details.mapCoordinates
          ? { source: "official_event_map", precision: "event_specific", approximate: false, reason: null }
          : { source: null, precision: "insufficient", approximate: null, reason: "The official event-detail page did not provide valid coordinates in its Event Location map embed; geocoding is required." });
        const verifiedDestinationEvidence = verifyNfaaDestinationEvidence({ sourceUrl: record.sourceUrl, sourceId: record.sourceId, calendarTitle, detailTitle: details.eventTitle });
        if (verifiedDestinationEvidence) {
          record.normalizedCandidate.classificationEvidence = {
            ...(record.normalizedCandidate.classificationEvidence || {}),
            officialEventDetail: verifiedDestinationEvidence,
          };
        }
        if (details.eventLocation) record.reasons = record.reasons.filter((reason) => reason !== "Calendar listing does not provide a reliably parsed physical event city and state");
        if (!details.hostName) record.reasons.push("Event detail page does not identify a Host Name");
        if (!details.eventLocation) record.reasons.push("Event detail page does not provide a parseable physical event address");
      } catch (error) {
        record.reasons.push(`Could not fetch event detail page: ${error.message}`);
      } finally {
        detailCompleted++;
        console.log(`NFAA event details fetched: ${detailCompleted}/${active.length}`);
      }
    }
  });
  await Promise.all(detailWorkers);

  // Approved source merge: keep the Indiana Field Archery Association listing's event data,
  // with the person listed by its companion listing as the Venue account owner.
  const hoosier = active.find((record) => record.sourceId === "38589");
  const hoosierCompanion = active.find((record) => record.sourceId === "38599");
  if (hoosier && hoosierCompanion) {
    hoosier.hostName = "Indiana Field Archery Association";
    hoosier.accOwner = hoosierCompanion.hostName || null;
    hoosier.normalizedCandidate.source.relatedUrls = [SOURCE_URL, hoosier.sourceUrl, hoosierCompanion.sourceUrl];
    mergedRecords.push({ status: "merged", sourceUrl: hoosierCompanion.sourceUrl, sourceId: "38599", mergedIntoSourceId: "38589", reasons: ["Approved Hoosier 690 merge: dates and physical location use source 38589; Host Name person uses companion source 38599"] });
  }

  for (const record of active) {
    if (record.sourceId === "38599" && hoosier && hoosierCompanion) continue;
    const details = record.details || {};
    const title = details.eventTitle || record.normalizedCandidate.sname;
    if (/^National Indoor League 2027\b/i.test(title)) {
      const group = buildGroup("nfaa-national-indoor-league-2027", "NFAA National Indoor League 2027", "league", record.sourceId);
      group.description = "National Indoor League program listing; nationwide participation does not represent a single local Shoot.";
      groups.set(group.groupId, group);
      programListings.push({ status: "program_listing", sourceUrl: record.sourceUrl, sourceId: record.sourceId, reasons: ["Nationwide League listing is a shared group, not one local Shoot"], groupCandidate: group });
      continue;
    }
    if (/^Collegiate Cup 2026\b/i.test(title)) {
      const group = buildGroup("nfaa-collegiate-cup-2026", "NFAA Collegiate Cup 2026", null, record.sourceId);
      group.description = "Distributed Collegiate Cup program; group type remains unconfirmed.";
      groups.set(group.groupId, group);
      programListings.push({ status: "program_listing", sourceUrl: record.sourceUrl, sourceId: record.sourceId, reasons: ["Distributed program listing is not a single local Shoot"], groupCandidate: group });
      continue;
    }

    const shoot = record.normalizedCandidate;
    const explicitAssociationOrganizerId = canonicalNfaaOrganizerId(record.hostName);
    if (explicitAssociationOrganizerId) {
      shoot.associationId = explicitAssociationOrganizerId;
      delete shoot.venueId;
    }
    if (record.sourceId === "38612" && /^Rumble Royale\s+-\s+Northeast Winter Indoor Series$/i.test(title)) {
      shoot.sname = "Rumble Royale";
      shoot.group = {
        groupId: "northeast-winter-indoor-series",
        groupName: "Northeast Winter Indoor Series",
        groupType: "series",
        ownerAssociationId: null,
      };
      const group = buildGroup(shoot.group.groupId, shoot.group.groupName, shoot.group.groupType, record.sourceId, null);
      group.description = "The official event page identifies Rumble Royale as one of three tournaments in the Northeast Winter Indoor Series, with series finals after the last event.";
      groups.set(group.groupId, group);
      shoot.sname = "Rumble Royale";
    }
    if (shoot.group && !groups.has(shoot.group.groupId)) groups.set(shoot.group.groupId, buildGroup(shoot.group.groupId, shoot.group.groupName, shoot.group.groupType, record.sourceId, shoot.group.ownerAssociationId));
    const eventLocation = shoot.eventLocation;
    let venue = null;
    if (explicitAssociationOrganizerId) {
      // Host Name explicitly identifies the canonical NFAA Association. The
      // physical tournament site remains eventLocation and is not a Venue.
    } else if (record.sourceId === "38589" && record.hostName === "Indiana Field Archery Association") {
      venue = makeHostVenue(record, record.hostName);
      venue.accOwner = record.accOwner || "";
    } else if (record.sourceId === "38612" && record.hostName === "Northeast Shooters Association") {
      venue = makeHostVenue(record, record.hostName);
    } else if (record.sourceId === "38633" && getTitleVenue(title) === "Screaming Eagle Archery of Alaska (Fairbanks)") {
      const location = eventLocation || {};
      shoot.sname = getShootTitle(title);
      venue = {
        venueId: location.city && location.state ? structuralVenueId("Screaming Eagle Archery of Alaska", location.city, location.state) : null,
        vname: "Screaming Eagle Archery of Alaska (Fairbanks)",
        isClaimed: false, accOwner: record.hostName || "",
        location: location.city && location.state ? { address: location.address ?? null, city: location.city, state: location.state, zip: location.zip ?? null, lat: location.lat ?? null, lng: location.lng ?? null } : null,
        contact: { phone: null, email: null, website: null, socials: [] }, sanctioningAssociationIds: ["NFAA"], rangeType: [],
        source: { name: SOURCE_NAME, url: record.sourceUrl, externalId: "38633" },
      };
    } else if (record.sourceId === "38635" && getTitleVenue(title) === "Hall's Arrow") {
      // The event title names Hall's Arrow, while Host Name is its listed contact.
      // The detail page's address is the Shoot location, not a confirmed Venue address.
      shoot.sname = getShootTitle(title);
      venue = {
        venueId: eventLocation?.city && eventLocation?.state ? structuralVenueId("Hall's Arrow", eventLocation.city, eventLocation.state) : null, vname: "Hall's Arrow",
        isClaimed: false, accOwner: record.hostName || "",
        location: null,
        contact: { phone: null, email: null, website: null, socials: [] }, sanctioningAssociationIds: ["NFAA"], rangeType: [],
        source: { name: SOURCE_NAME, url: record.sourceUrl, externalId: "38635" },
      };
    } else if (record.sourceId === "38605" && record.hostName === "Straight Arrow Bowhunters") {
      // The event detail identifies Straight Arrow Bowhunters as host; the NFAA
      // directory lists the same Redding organization as Straight Arrow Bow Hunters Inc.
      const approvedVenueId = "straight-arrow-bow-hunters-inc-redding-ca";
      const matchedVenue = directoryVenues.find((candidate) => candidate.venueId === approvedVenueId);
      if (matchedVenue) {
        venue = { ...matchedVenue, accOwner: record.hostName };
      }
    } else {
      const titleVenue = getTitleVenue(title);
      const hostVenue = findDirectoryVenue(record.hostName, directoryVenues, eventLocation);
      const titleMatch = findDirectoryVenue(titleVenue, directoryVenues, eventLocation);
      // Venue is the organizing organization; its base address need not equal the Shoot's physical site.
      const match = hostVenue || titleMatch;
      if (match) {
        const hostIsVenueName = hostVenue && match.venueId === hostVenue.venueId;
        venue = { ...match, accOwner: hostIsVenueName ? match.accOwner : record.hostName || match.accOwner };
        if (titleMatch && match.venueId === titleMatch.venueId) {
          const separator = title.lastIndexOf(" - ");
          if (separator > 0) shoot.sname = clean(title.slice(0, separator));
        }
      } else if (record.sourceId === "38614" && titleVenue === "Northeast Shooters Association") {
        venue = makeHostVenue(record, "Northeast Shooters Association");
        venue.accOwner = record.hostName || "";
        shoot.sname = getShootTitle(title);
      } else if (isOrganizationHost(record.hostName)) {
        venue = makeHostVenue(record);
      }
    }
    if (venue?.venueId && shoot.sname && shoot.date) {
      shoot.venueId = venue.venueId;
      shoot.shootId = structuralId(shoot.sname, shoot.date, shoot.venueId);
    } else if (explicitAssociationOrganizerId && shoot.sname && shoot.date) {
      shoot.shootId = sourceAssociationShootId(shoot.sname, shoot.date, explicitAssociationOrganizerId);
    }
    // Venue identity is independently useful: keep an identified Venue even
    // when the related event is missing a stable source ID or Shoot fields.
    const hasOrganizer = Boolean(venue?.venueId || explicitAssociationOrganizerId);
    if (hasOrganizer && eventLocation && record.sourceId && shoot.sname && shoot.date && shoot.shootId) {
      record.status = "valid";
      record.reasons = [];
      record.normalizedCandidate = shoot;
      validRecords.push(shoot);
    } else {
      record.status = "needs_review";
      if (!record.sourceId) record.reasons.push("Official listing does not expose a stable source event ID");
      if (!eventLocation) record.reasons.push("Physical event location could not be parsed from the event detail address");
      if (!hasOrganizer) record.reasons.push("Could not confirm the organizing Venue from Host Name or an exact NFAA directory match");
      if (!shoot.sname || !shoot.date || !hasOrganizer) record.reasons.push("Event name, date, and canonical organizer reference are required to derive shootId");
      if (!hasOrganizer || !shoot.shootId) record.reasons.push("Missing canonical organizer reference or shootId; candidate requires review");
      record.reasons = record.reasons.filter((reason) => reason !== "Calendar listing does not establish a canonical organizing Venue; confirm the event host before import");
      const eventTitle = getShootTitle(title);
      if (eventTitle !== title) {
        record.titleVenueCandidate = getTitleVenue(title);
        shoot.sname = eventTitle;
      }
      record.normalizedCandidate = shoot;
      reviewRecords.push(record);
    }
  }
  const uniqueVenues = [];
  const groupRecords = [...groups.values()];
  if (validRecords.length) {
    const wrapped = validRecords.map((normalizedCandidate) => ({
      status: "valid",
      reasons: [],
      normalizedCandidate,
      coordinateEvidence: coordinateEvidenceBySourceId.get(String(normalizedCandidate.source?.externalId)) || null,
    }));
    const located = await geocodeShootLocations(wrapped, {
      skipUncachedGeocoding,
      allowCityFallbackWhenAddressPresent: false,
      requireVerifiedAddressMatch: true,
    });
    for (const record of [...located.ready, ...located.review]) {
      const sourceId = String(record.normalizedCandidate?.source?.externalId || "");
      if (!record.coordinateEvidence || record.coordinateEvidence.precision === "insufficient") {
        const location = record.normalizedCandidate?.eventLocation;
        record.coordinateEvidence = location?.lat != null && location?.lng != null
          ? {
            source: skipUncachedGeocoding ? "geocoder_cache" : "geocoder",
            precision: location.address ? "address_query_unverified" : "city_state_approximate",
            approximate: location.address ? null : true,
            reason: location.address
              ? "The official event map had no usable coordinates; an address-query result was used, but the cache does not retain a precision match record."
              : "The official event map had no usable coordinates or street address; city/state coordinates were used under the existing location policy.",
          }
          : {
            source: null,
            precision: "insufficient",
            approximate: null,
            reason: location?.address
              ? "The official event map had no usable coordinates and address geocoding did not resolve; city/state fallback is disabled when a street address is present."
              : "The official event map had no usable coordinates and location evidence was insufficient for geocoding.",
          };
      }
      coordinateEvidenceBySourceId.set(sourceId, record.coordinateEvidence);
    }
    validRecords.splice(0, validRecords.length, ...located.ready.map((record) => record.normalizedCandidate));
    reviewRecords.push(...located.review);
  }
  reviewRecords.push(...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const processedShoots = processShootCollections(validRecords, reviewRecords);
  validRecords.splice(0, validRecords.length, ...processedShoots.validRecords);
  reviewRecords.splice(0, reviewRecords.length, ...processedShoots.reviewRecords);
  cleanValidatedNfaaDescriptions(validRecords, scheduleClausesBySourceId);
  moveInvalidCandidatesToReview(uniqueVenues, "Venue", reviewRecords);
  moveInvalidGroupsToReview(groupRecords, reviewRecords);
  if (apply && (uniqueVenues.length || groupRecords.length || validRecords.length)) {
    console.log(JSON.stringify({
      writePlan: {
        databaseTarget: "ASFinder-Dev",
        collections: {
          venues: uniqueVenues,
          shootGroups: groupRecords,
          shoots: validRecords,
        },
      },
    }, null, 2));
  }
  const venuesWritten = 0;
  const groupsWritten = await writeGroups(groupRecords, apply);
  const written = await writeShoots(validRecords, apply);
  const programListingSourceIds = new Set(programListings.map((record) => String(record.sourceId || "")));
  for (const record of active) {
    const sourceId = String(record.sourceId || "");
    if (!coordinateEvidenceBySourceId.has(sourceId)) {
      coordinateEvidenceBySourceId.set(sourceId, { source: null, precision: "insufficient", approximate: null, reason: "The event detail page could not be fetched or did not provide a parseable physical location." });
    }
  }
  const allCoordinateEvidence = active.filter((record) => !programListingSourceIds.has(String(record.sourceId || ""))).map((record) => ({
    sourceId: String(record.sourceId || ""),
    sourceUrl: record.sourceUrl,
    ...(coordinateEvidenceBySourceId.get(String(record.sourceId || "")) || {}),
  }));
  const report = { scraperName: "NFAA-Events-V2", sourceUrl: SOURCE_URL, runTimestamp: new Date().toISOString(), databaseTarget: "ASFinder-Dev", apply, previewLimit: limit, truncated, geocodingMode: skipUncachedGeocoding ? "cached_only_preview" : "normal", counts: { scanned: candidates.length + calendarReviewRecords.length + discardedRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processedShoots.destinationReviewRecords.length, discarded: discardedRecords.length + expired.length + processedShoots.expiredRecords.length, expired: expired.length + processedShoots.expiredRecords.length, written, venuesWritten, groupsWritten }, validRecords, venueRecords: uniqueVenues, groupRecords, programListings, mergedRecords, coordinateEvidence: allCoordinateEvidence, reviewRecords, destinationReviewRecords: processedShoots.destinationReviewRecords, discardedRecords: [...discardedRecords, ...expired, ...processedShoots.expiredRecords] };
  const reports = await writeReviewReport(report, "nfaa-events-review");
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) scrapeNfaaEvents().catch((error) => { console.error(`NFAA events scraper failed: ${error.message}`); process.exitCode = 1; });
