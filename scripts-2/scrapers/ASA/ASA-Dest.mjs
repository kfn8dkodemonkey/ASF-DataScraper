import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { structuralId, insertOnly, assignMultiLocationIds } from "../../insert-only.mjs";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import { SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { geocodeShootLocations } from "../../location-utils.mjs";
import { applyEventClassification, moveInvalidCandidatesToReview } from "../../candidate-validator.mjs";
import { processShootCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://asaarchery.com/pro-am/";
const ASA_GROUP = { groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerAssociationId: "ASA" };
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const STATES = { alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY" };
const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
const spacedCalendarText = (value) => clean(value).replace(/([A-Za-z])(?=(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b)/gi, "$1 ");

function parseDates(text) {
  const match = clean(text).match(/([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\s*[-–—]\s*(?:([A-Za-z]{3,9})\s+)?(\d{1,2})(?:st|nd|rd|th)?,?\s*(20\d{2})/i);
  if (!match) return null;
  const month = MONTHS[match[1].slice(0, 3).toLowerCase()];
  const endMonth = match[3] ? MONTHS[match[3].slice(0, 3).toLowerCase()] : month;
  if (!month || !endMonth) return null;
  const year = Number(match[5]);
  const endYear = endMonth < month ? year + 1 : year;
  const date = (yearNumber, monthNumber, day) => `${yearNumber}-${String(monthNumber).padStart(2, "0")}-${String(Number(day)).padStart(2, "0")}`;
  const startDate = date(year, month, match[2]), endDate = date(endYear, endMonth, match[4]);
  const validDate = value => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  return validDate(startDate) && validDate(endDate) && endDate >= startDate ? { date: startDate, endDate } : null;
}

export function normalizeAsaDestinations(html, { detailPages = [] } = {}) {
  const $ = cheerio.load(html);
  const records = [];
  const discardedRecords = [];
  $("script,style,noscript,header,nav,footer").remove();
  const bodyHtml = $("body").html() || "";
  const separatedHtml = bodyHtml
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|article|section|tr)>/gi, "\n");
  const lines = cheerio.load(`<div>${separatedHtml}</div>`)("div").text()
    .split(/\n+/).map(clean).filter(Boolean);
  const callToAction = /^(?:register|tournament info)$/i;
  const dateLine = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}/i;
  const locationPattern = /^(.+?),\s*([A-Z]{2}|[A-Z][A-Z ]+)$/i;
  const sourceEvents = $("a[href*='/events/']").toArray().map((anchor) => {
    const href = $(anchor).attr("href");
    let url = null;
    try {
      const parsed = new URL(href, SOURCE_URL);
      if (parsed.hostname === new URL(SOURCE_URL).hostname && /^\/events\/[^/]+\/?$/i.test(parsed.pathname)) url = parsed.toString();
    } catch {}
    const context = $(anchor).parents().toArray().map(element => spacedCalendarText($(element).text()))
      .find(value => parseDates(value) && value.includes(",")) || "";
    return { url, context };
  }).filter((event) => event.url);
  const seenEvents = new Set();

  for (let index = 0; index < lines.length; index += 1) {
    if (!dateLine.test(lines[index])) continue;
    const dates = parseDates(lines[index]);
    if (!dates) {
      const rawTitle = lines[index - 2] || lines[index - 1] || "Unknown ASA event";
      if (!/(?:pro\/?am|classic|championship)/i.test(rawTitle)) continue;
      const candidate = { isVerified: false, isLeague: false, shootId: null, sname: rawTitle,
        venueId: null, associationId: null, date: null, endDate: null, eventLocation: null,
        group: { ...ASA_GROUP }, sanctioningAssociationIds: ["ASA"],
        source: { name: "ASA Pro/Am Events", url: SOURCE_URL, externalId: null, relatedUrls: [], lastSeenAt: new Date() } };
      applyEventClassification(candidate);
      records.push({ status: "needs_review", reasons: ["Date-like source entry could not be parsed into a valid date range"], normalizedCandidate: candidate });
      continue;
    }
    let locationIndex = index - 1;
    while (locationIndex >= 0 && callToAction.test(lines[locationIndex])) locationIndex -= 1;
    const rawLocation = lines[locationIndex] || "";
    const locationMatch = rawLocation.match(locationPattern);
    const stateText = locationMatch ? clean(locationMatch[2]) : "";
    const state = stateText.length === 2 ? stateText.toUpperCase() : STATES[stateText.toLowerCase()] || null;
    const explicitlyUnknownLocation = /^TBD$/i.test(rawLocation);
    const city = locationMatch && state && !explicitlyUnknownLocation ? clean(locationMatch[1]) : null;
    let titleIndex = locationIndex - 1;
    while (titleIndex >= 0 && callToAction.test(lines[titleIndex])) titleIndex -= 1;
    const title = lines[titleIndex] || "";
    if (!title || !/(?:pro\/?am|classic|championship)/i.test(title)) continue;
    const eventKey = `${title.toLowerCase()}|${city || ""}|${state || ""}|${dates.date}`;
    if (seenEvents.has(eventKey)) continue;
    seenEvents.add(eventKey);
    const normalizedLocation = value => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const matchingLinks = sourceEvents.filter(event => {
      const linkDates = parseDates(event.context);
      const contextMatchesLocation = normalizedLocation(event.context).includes(normalizedLocation(rawLocation));
      return linkDates?.date === dates.date && linkDates?.endDate === dates.endDate && contextMatchesLocation;
    });
    const detailUrl = matchingLinks.length === 1 ? matchingLinks[0].url : null;
    const sourceId = null; // ASA event pages expose stable official URLs, not a source record ID.
    const candidate = {
      isVerified: false,
      isLeague: false,
      sname: title,
      venueId: null,
      associationId: null,
      date: dates.date,
      endDate: dates.endDate,
      eventType: undefined,
      // The source provides a city/state but no explicit range or site name.
      eventLocation: city && state ? { name: null, address: null, city, state, zip: null, lat: null, lng: null } : null,
      group: { ...ASA_GROUP },
      sanctioningAssociationIds: ["ASA"],
      source: { name: "ASA Pro/Am Events", url: detailUrl || SOURCE_URL, externalId: sourceId, relatedUrls: [SOURCE_URL], lastSeenAt: new Date() },
    };
    candidate.shootId = candidate.venueId && candidate.sname && candidate.date ? structuralId(candidate.sname, candidate.date, candidate.venueId) : null;
    const reasons = [];
    if (!detailUrl) reasons.push(matchingLinks.length ? "Multiple official ASA detail links match this event's dates and location" : "Could not match this event to an official ASA detail link by dates and location");
    if (!candidate.venueId && !candidate.associationId) reasons.push("Official ASA event pages do not explicitly identify an organizing Venue or Association");
    if (!candidate.shootId) reasons.push("Event name, date, and a source-confirmed organizer are required to derive shootId");
    if (!city || !state) reasons.push("Source lacks confirmed physical location needed for the Shoot ID and event site");
    if ((!city || !state) && !explicitlyUnknownLocation) reasons.push("Source does not provide a confirmed physical event location");
    candidate.classificationEvidence = { officialProgramId: "asa-pro-am" };
    applyEventClassification(candidate);
    records.push({ status: reasons.length ? "needs_review" : "valid", reasons, detailUrl, normalizedCandidate: candidate });
  }
  return { records: enrichRecords(records, detailPages), discardedRecords };
}

function parseDetailPage(html) {
  const $ = cheerio.load(html);
  $("script,style,noscript,header,nav,footer").remove();
  const body = clean($("body").text());
  const title = clean($("h1").first().text()) || null;
  const dateText = body.match(/Event Date\s*:\s*(.*?)(?=Timezone\s*:|Location\s*:|Address\s*:|$)/i)?.[1];
  const dates = dateText ? parseDates(dateText) : null;
  const siteName = clean(body.match(/Location\s*:\s*(.*?)(?=Address\s*:|GPS Coordinates\s*:|Hotels\s*\+|Schedule\s*:|$)/i)?.[1]) || null;
  const address = clean(body.match(/Address\s*:\s*(.*?)(?=GPS Coordinates\s*:|Hotels\s*\+|Schedule\s*:|Range Assignments\s*:|$)/i)?.[1]) || null;
  const coordinates = body.match(/GPS Coordinates\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i);
  const addressParts = address?.split(",").map(clean).filter(Boolean) || [];
  const trailing = addressParts.at(-1)?.match(/^([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/i);
  const stateZip = addressParts.at(-2)?.match(/^([A-Z]{2})\s*,?\s*(\d{5}(?:-\d{4})?)?$/i);
  const stateName = addressParts.at(-2)?.toLowerCase();
  const state = trailing?.[1]?.toUpperCase() || stateZip?.[1]?.toUpperCase() || STATES[stateName] || null;
  const zip = trailing?.[2] || stateZip?.[2] || addressParts.find(part => /^\d{5}(?:-\d{4})?$/.test(part)) || null;
  const city = state ? addressParts[addressParts.length - (trailing ? 2 : stateZip ? 3 : 2)] || null : null;
  return { title, dates, siteName, address, city, state, zip,
    lat: coordinates ? Number(coordinates[1]) : null, lng: coordinates ? Number(coordinates[2]) : null };
}

function detailLocationMatchesSummary(detail, summary) {
  return Boolean(detail?.state && summary?.state && detail.state === summary.state);
}

function detailDatesMatchSummary(detail, summary) {
  return Boolean(detail?.dates && detail.dates.date === summary.date && detail.dates.endDate === summary.endDate);
}

function enrichRecords(records, detailPages) {
  const pages = new Map(detailPages.map(page => [page.url, page]));
  for (const record of records) {
    const candidate = record.normalizedCandidate;
    const page = pages.get(record.detailUrl);
    if (!record.detailUrl) continue;
    if (!page?.html) {
      record.detailStatus = "unavailable";
      record.detailParseStatus = "not_available";
      record.reasons.push(`ASA event detail page could not be fetched${page?.error ? `: ${page.error}` : ""}`);
      record.status = "needs_review";
      continue;
    }
    record.detailStatus = "fetched";
    const detail = parseDetailPage(page.html);
    record.detailParseStatus = detail.title || detail.dates || detail.siteName || detail.address ? "parsed" : "incomplete";
    const summary = { date: candidate.date, endDate: candidate.endDate,
      city: candidate.eventLocation?.city || null, state: candidate.eventLocation?.state || null };
    const datesMatch = detailDatesMatchSummary(detail, summary);
    const locationMatches = detailLocationMatchesSummary(detail, summary);
    record.detailComparison = {
      summary: { title: candidate.sname, date: summary.date, endDate: summary.endDate, city: summary.city, state: summary.state },
      detail: { title: detail.title, date: detail.dates?.date || null, endDate: detail.dates?.endDate || null, siteName: detail.siteName, address: detail.address, city: detail.city, state: detail.state, zip: detail.zip, lat: detail.lat, lng: detail.lng },
      datesMatch, stateMatches: locationMatches,
    };
    if (!locationMatches) {
      record.reasons.push("ASA detail page location conflicts with its calendar event; detail location values were not applied");
      record.status = "needs_review";
      continue;
    }
    if (!datesMatch) {
      // The page is the official detail target linked from the matched event
      // card. Prefer its explicit title/date values, while retaining the
      // summary/detail comparison and routing the discrepancy to review.
      record.reasons.push("ASA detail page dates conflict with its calendar event; detail values were retained and the candidate remains in review");
      record.status = "needs_review";
    }
    if (detail.title) candidate.sname = detail.title;
    if (detail.dates) {
      candidate.date = detail.dates.date;
      candidate.endDate = detail.dates.endDate;
    }
    if (detail.city && detail.state) {
      candidate.eventLocation = { name: detail.siteName, address: detail.address, city: detail.city,
        state: detail.state, zip: detail.zip, lat: detail.lat, lng: detail.lng };
    } else if (candidate.eventLocation && detail.siteName) candidate.eventLocation.name = detail.siteName;
    candidate.shootId = candidate.venueId && candidate.sname && candidate.date
      ? structuralId(candidate.sname, candidate.date, candidate.venueId) : null;
    candidate.source.url = record.detailUrl;
    applyEventClassification(candidate);
  }
  return records;
}

export function getAsaDetailUrls(html) {
  const $ = cheerio.load(html);
  const urls = [];
  $("a[href*='/events/']").each((_, anchor) => {
    const context = $(anchor).parents().toArray().map(element => spacedCalendarText($(element).text()))
      .find(value => parseDates(value) && value.includes(","));
    if (!context) return;
    try {
      const url = new URL($(anchor).attr("href"), SOURCE_URL);
      if (url.hostname === new URL(SOURCE_URL).hostname && /^\/events\/[^/]+\/?$/i.test(url.pathname)) urls.push(url.toString());
    } catch {}
  });
  return [...new Set(urls)];
}

async function writeReport(document) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, `asa-dest-review-${stamp}.json`);
  const csvPath = path.join(REPORT_DIR, `asa-dest-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, `${JSON.stringify(document, null, 2)}\n`);
  const rows = [...document.validRecords, ...document.reviewRecords, ...document.discardedRecords];
  const quote = (value) => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  const headers = ["status", "sourceUrl", "sourceExternalId", "reasons", "normalizedCandidate"];
  await fs.writeFile(csvPath, `${[headers.map(quote).join(","), ...rows.map((row) => headers.map((key) => quote(row[key] ?? row.normalizedCandidate?.source?.[key === "sourceExternalId" ? "externalId" : "url"])).join(","))].join("\r\n")}\r\n`);
  return { jsonPath, csvPath };
}

export async function applyRecords(records, reviewRecords, { database = mongoose.connection.db, Shoot = mongoose.models.ASADestShootV2 || mongoose.model("ASADestShootV2", ShootV2Schema), insert = insertOnly } = {}) {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") throw new Error(`ASA Destination writes are restricted to ASFinder-Dev; configured target is ${SCRAPER_DATABASE_NAME}`);
  let written = 0;
  const associations = database.collection("associations");
  const groups = database.collection("shootGroups");
  const venues = database.collection("venues");
  const [association, group] = await Promise.all([
    associations.findOne({ AssocID: "ASA" }),
    groups.findOne({ groupId: ASA_GROUP.groupId }),
  ]);
  const catalogIssues = [];
  if (!association) catalogIssues.push("Canonical Association ASA is missing; no Shoot was inserted");
  if (!group || group.groupName !== ASA_GROUP.groupName || group.groupType !== ASA_GROUP.groupType || group.ownerAssociationId !== ASA_GROUP.ownerAssociationId) {
    catalogIssues.push("Canonical ShootGroup asa-pro-am is missing or does not match the ASA Pro/Am catalog record; no Shoot was inserted");
  }
  const rejectedCandidates = new Set();
  for (const candidate of records) {
    let reasons = [...catalogIssues];
    const hasVenueOrganizer = Boolean(candidate.venueId);
    const hasAssociationOrganizer = Boolean(candidate.associationId);
    if (hasVenueOrganizer === hasAssociationOrganizer) {
      reasons.push("Shoot requires exactly one source-confirmed organizing Venue or Association");
    } else if (hasVenueOrganizer) {
      const venue = await venues.findOne({ venueId: candidate.venueId });
      if (!venue) reasons.push(`Organizing Venue ${candidate.venueId} does not resolve to an existing catalog record`);
    } else {
      const organizerAssociation = await associations.findOne({ AssocID: candidate.associationId });
      if (!organizerAssociation) reasons.push(`Organizing Association ${candidate.associationId} does not resolve to an existing catalog record`);
    }
    if (reasons.length) {
      reviewRecords.push({ status: "needs_review", sourceUrl: candidate.source?.url, reasons, normalizedCandidate: candidate });
      rejectedCandidates.add(candidate);
      continue;
    }
    const result = await insert(Shoot, { shootId: candidate.shootId }, candidate, "Shoot");
    if (result.inserted) written++;
    else if (result.needsReview) {
      reviewRecords.push({ status: "needs_review", sourceUrl: candidate.source?.url, reasons: [result.error || "Shoot insertion validation requires review"], normalizedCandidate: candidate });
      rejectedCandidates.add(candidate);
    }
  }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (rejectedCandidates.has(records[index])) records.splice(index, 1);
  }
  return written;
}

export async function scrapeAsaDest({
  apply = process.argv.includes("--apply"),
  skipUncachedGeocoding = process.env.ASA_DEST_PREVIEW_SKIP_UNCACHED_GEOCODING === "1",
} = {}) {
  if (apply && skipUncachedGeocoding) throw new Error("ASA Destination cached-only geocoding is preview-only and cannot be used with --apply");
  const response = await axios.get(SOURCE_URL, { timeout: 20000, headers: { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" } });
  const detailPages = await Promise.all(getAsaDetailUrls(response.data).map(async url => {
    try {
      const detail = await axios.get(url, { timeout: 20000, headers: { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" } });
      return { url, html: String(detail.data) };
    } catch (error) { return { url, html: null, error: error.message }; }
  }));
  const { records, discardedRecords } = normalizeAsaDestinations(response.data, { detailPages });
  let validRecords = records.filter((record) => record.status === "valid").map((record) => record.normalizedCandidate);
  let reviewRecords = records.filter((record) => record.status !== "valid");
  let located;
  if (skipUncachedGeocoding) {
    located = await geocodeShootLocations(records, { skipUncachedGeocoding: true });
    validRecords = located.ready.filter(record => record.status === "valid").map(record => record.normalizedCandidate);
    reviewRecords = [
      ...located.ready.filter(record => record.status !== "valid"),
      ...located.review,
    ];
    located = { review: [] };
  } else {
    located = await geocodeShootLocations(validRecords.map(normalizedCandidate => ({ status: "valid", reasons: [], normalizedCandidate })));
    validRecords = located.ready.map(record => record.normalizedCandidate);
    reviewRecords.push(...located.review);
  }
  reviewRecords.push(...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let written = 0;
  if (apply) {
    if (validRecords.length) {
      if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
      await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
      try { written = await applyRecords(validRecords, reviewRecords); }
      finally { await mongoose.disconnect(); }
    }
  }
  discardedRecords.push(...processed.expiredRecords);
  const report = { scraperName: "ASA-Dest", sourceUrl: SOURCE_URL, runTimestamp: new Date().toISOString(), databaseTarget: "ASFinder-Dev", apply, geocodingMode: skipUncachedGeocoding ? "cached_only_preview" : "normal", counts: { scanned: records.length + discardedRecords.length - processed.expiredRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processed.destinationReviewRecords.length, discarded: discardedRecords.length, expired: processed.expiredRecords.length, written }, validRecords, reviewRecords, destinationReviewRecords: processed.destinationReviewRecords, discardedRecords };
  const reports = await writeReport(report);
  console.log(JSON.stringify({ ...report.counts, reports }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) scrapeAsaDest().catch((error) => { console.error(`ASA destination preview failed: ${error.message}`); process.exitCode = 1; });
