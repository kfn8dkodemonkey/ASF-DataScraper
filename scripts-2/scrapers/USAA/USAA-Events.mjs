import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { insertOnly, assignMultiLocationIds } from "../../insert-only.mjs";
import { localDateOnly } from "../../shoot-expiration.mjs";
import { fileURLToPath } from "node:url";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import VenueV2Schema from "../../models/VenueV2Schema.mjs";
import { SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { normalizeStateCode } from "../../../scripts/utils/stateParser.mjs";
import { geocodeShootLocations, geocodeVenueLocations } from "../../location-utils.mjs";
import { applyEventClassification, moveInvalidCandidatesToReview } from "../../candidate-validator.mjs";
import { processShootCollections, processVenueCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://www.usarchery.org/events/find-an-event";
const SOURCE_NAME = "USA Archery Event Calendar";
const ASSOCIATION_ID = "USA_ARCHERY";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
const slug = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const stableNumber = (value) => Math.abs([...value].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 0));

function parseDate(value) {
  // Calendar cells can prefix the date with a day-of-month label (for example,
  // "01 09/01/2026"). Extract the actual date instead of rejecting the row.
  const match = clean(value).match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (!match) return null;
  const [, month, day, year] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.getUTCMonth() === Number(month) - 1 && date.getUTCDate() === Number(day)
    ? date.toISOString().slice(0, 10)
    : null;
}

function parseCalendar(html, calendarUrl = SOURCE_URL) {
  const $ = cheerio.load(html);
  const rows = [];
  $("a").each((_, anchor) => {
    const link = $(anchor);
    const text = clean(link.text());
    const href = link.attr("href");
    if (!href || !/find out more/i.test(text)) return;
    const row = link.closest("tr");
    if (!row.length) return;
    const cells = row.find("td").toArray().map((cell) => clean($(cell).text()));
    if (cells.length < 5) return;
    rows.push({
      sourceUrl: new URL(href, calendarUrl).toString(),
      raw: { startDate: cells[0], title: cells[1], level: cells[2], state: cells[3], endDate: cells[4] },
    });
  });
  return rows;
}

function extractDetail(html, eventTitleHint = null) {
  const $ = cheerio.load(html);
  $("script, style, noscript, nav, footer").remove();
  const body = clean($("body").text());
  const headingTitles = $("h1").toArray().map((element) => clean($(element).text()))
    .filter((value) => value && !/^(?:event information|events?)$/i.test(value));
  const metaTitle = clean($("meta[property='og:title']").attr("content")?.replace(/\s*[—|:-]\s*USA Archery.*$/i, ""));
  const title = clean(eventTitleHint) || headingTitles.at(-1) || (metaTitle && !/^(?:event information|events?)$/i.test(metaTitle) ? metaTitle : null);
  const addressMatch = body.match(/Address\s*:\s*\|?\s*(.*?)(?=\s*(?:Hosted by|Host|Organizer|Event Overview|Email|Contact|Start Date|End Date|Disciplines|Entry List)\s*:|$)/i);
  const address = clean(addressMatch?.[1]?.replace(/\|/g, " ")) || null;
  const hostMatch = body.match(/(?:Hosted by|Host(?: Name)?|Organizer|Organized by)\s*:\s*\|?\s*(.{2,160}?)(?=\s*(?:Event Overview|Address|Email|Contact|Start Date|End Date|Disciplines|Entry List)\s*:|\s*#|$)/i);
  const mapLink = $("a[href*='maps.google'], a[href*='google.com/maps'], a[href^='geo:']").first().attr("href") || null;
  const addressParts = address?.split(",").map(clean).filter(Boolean) || [];
  const looksLikeStreetAddress = value => /^(?:\d+(?:[-/][A-Z0-9]+)?\s+|\bP\.?\s*O\.?\s+Box\b)/i.test(value || "");
  const explicitSiteName = addressParts.length > 1 && !looksLikeStreetAddress(addressParts[0])
    && addressParts.slice(1).some(looksLikeStreetAddress) ? addressParts[0] : null;
  const countryIndex = addressParts.findIndex((part) => /^(United States(?: of America)?|USA|US)$/i.test(part));
  const countryStateIndex = countryIndex > 0 ? countryIndex - 1 : -1;
  const domesticState = addressParts.at(-1)?.match(/^([A-Z]{2})\s+(\d{5}(?:-\d{4})?)$/i);
  const stateIndex = countryStateIndex >= 0 ? countryStateIndex : domesticState ? addressParts.length - 1 : -1;
  const state = countryStateIndex >= 0 ? normalizeStateCode(addressParts[stateIndex]) : domesticState?.[1]?.toUpperCase() || null;
  const city = stateIndex > 0 ? addressParts[stateIndex - 1] : null;
  const postalCode = addressParts.find((part) => /^\d{5}(?:-\d{4})?$/.test(part)) || domesticState?.[2] || null;
  // The address on a virtual program page may be USA Archery's mailing
  // address rather than a physical event site. Do not treat it as a venue.
  const physicalAddress = Boolean(address && city && state && !/\bvirtual\b/i.test(title));
  const normalizedPhysicalAddress = explicitSiteName ? addressParts.slice(1).join(", ") : address;
  const venueName = hostMatch ? clean(hostMatch[1]) : null;
  const sanctioningConfirmed = /USA Archery\s+(?:Sanctioned|Sanctioning)/i.test(body);
  const officialProgramLabel = /\b(?:USA Archery\s+)?USAT\s+Qualifier(?:\s+Series)?\b/i.test(body)
    ? "USA Archery USAT Qualifier Series"
    : null;
  return {
    title: title || null,
    hostName: venueName,
    address,
    isVirtual: /\bvirtual\b/i.test(title || ""),
    sanctioningConfirmed,
    officialProgramLabel,
    eventLocation: physicalAddress ? {
      name: explicitSiteName, address: normalizedPhysicalAddress, city, state, zip: postalCode,
    } : null,
    mapLink,
  };
}

export function normalizeUsaaPages(pages, { now = new Date() } = {}) {
  const candidates = [], reviewRecords = [], discardedRecords = [], seen = new Set();
  for (const page of pages) {
    if (seen.has(page.sourceUrl)) continue;
    seen.add(page.sourceUrl);
    const start = parseDate(page.raw.startDate), end = parseDate(page.raw.endDate);
    const detail = page.html ? extractDetail(page.html, page.raw.title) : {};
    // Calendar row titles are event-specific; the detail page can include
    // generic/footer headings such as "Event Information" or "About".
    const title = clean(page.raw.title) || detail.title || null;
    const eventLevel = clean(page.raw.level) || null;
    const sourceId = new URL(page.sourceUrl).pathname.replace(/\/+$/, "").split("/").filter(Boolean).at(-1) || null;
    const officialEventDetail = page.html && sourceId && detail.officialProgramLabel ? {
      identityId: "usa-archery-usat-qualifier-series",
      officialDetailVerified: true,
      officialEventId: sourceId,
      officialSourceUrl: page.sourceUrl,
      officialProgramLabel: detail.officialProgramLabel,
    } : null;
    const classificationEvidence = {
      ...(eventLevel ? { eventLevel } : {}),
      ...(officialEventDetail ? { officialEventDetail } : {}),
    };
    if (!title) {
      discardedRecords.push({ status: "discarded", sourceUrl: page.sourceUrl, sourceId, raw: page.raw, reasons: ["Missing event title"] });
      continue;
    }
    if (!start || !end || end < start) {
      const normalizedCandidate = { isVerified: false, shootId: null, sname: title, venueId: null, date: start, endDate: end, isLeague: false, eventLocation: null, group: null, sanctioningAssociationIds: detail.sanctioningConfirmed ? [ASSOCIATION_ID] : [], classificationEvidence, source: { name: SOURCE_NAME, url: page.sourceUrl, externalId: sourceId, relatedUrls: [SOURCE_URL], lastSeenAt: now } };
      applyEventClassification(normalizedCandidate);
      reviewRecords.push({ status: "needs_review", sourceUrl: page.sourceUrl, sourceId, raw: page.raw, level: eventLevel, reasons: ["Missing or invalid event date range"], normalizedCandidate });
      continue;
    }
    const reasons = [];
    if (!detail.hostName) reasons.push("Detail page does not explicitly identify an organizing Venue");
    if (!detail.eventLocation && !detail.isVirtual) reasons.push("Detail page does not provide a physical event site with city and state");
    if (!detail.hostName && !detail.isVirtual) reasons.push("Detail page does not identify a canonical organizing Venue");
    const site = detail.eventLocation || {};
    // USAA's generic event Address identifies the physical Shoot site, not the
    // organizer's operating Venue address. Do not derive or persist a Venue
    // location/ID from it without separate source confirmation.
    const venueId = null;
    const venueCandidate = null;
    const normalizedCandidate = {
      isVerified: false, isLeague: false, shootId: null, sname: title, venueId, date: start, endDate: end,
      eventLocation: detail.eventLocation || null, group: null,
      sanctioningAssociationIds: detail.sanctioningConfirmed ? [ASSOCIATION_ID] : [],
      classificationEvidence,
      source: { name: SOURCE_NAME, url: page.sourceUrl, externalId: sourceId, relatedUrls: [SOURCE_URL], lastSeenAt: now },
    };
    applyEventClassification(normalizedCandidate);
    if (!sourceId) reasons.push("Detail page has no stable event permalink ID");
    if (!normalizedCandidate.venueId) reasons.push("Venue name, city, and state are required to derive venueId");
    if (!normalizedCandidate.shootId) reasons.push("Event name, date, and venueId are required to derive shootId");
    candidates.push({ status: reasons.length ? "needs_review" : "valid", reasons, level: eventLevel, hostName: detail.hostName, venueCandidate, raw: page.raw, detail: { address: detail.address, mapLink: detail.mapLink }, normalizedCandidate });
  }
  return { candidates, reviewRecords, discardedRecords };
}

async function fetchCalendar() {
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" };
  const response = await axios.get(SOURCE_URL, { timeout: 30000, headers });
  const html = String(response.data), $ = cheerio.load(html);
  const eventMap = new Map(parseCalendar(html).map((record) => [record.sourceUrl, record]));
  const loadMore = $("a").filter((_, element) => /load more/i.test(clean($(element).text()))).first().attr("href");
  if (loadMore) {
    const moreUrl = new URL(loadMore, SOURCE_URL).toString();
    const moreResponse = await axios.get(moreUrl, { timeout: 30000, headers });
    for (const record of parseCalendar(String(moreResponse.data), moreUrl)) eventMap.set(record.sourceUrl, record);
  }
  const pages = [];
  for (const record of eventMap.values()) {
    try {
      const detail = await axios.get(record.sourceUrl, { timeout: 20000, headers });
      pages.push({ ...record, html: String(detail.data) });
    } catch (error) {
      pages.push({ ...record, html: null, fetchError: error.message });
    }
  }
  return { pages, calendarRows: eventMap.size };
}

async function writeReports(report) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = report.runTimestamp.replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, `usaa-events-review-${stamp}.json`);
  const csvPath = path.join(REPORT_DIR, `usaa-events-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
  const rows = [...report.reviewRecords, ...report.discardedRecords];
  const headers = ["status", "sourceUrl", "sourceId", "reasons", "raw", "detail", "normalizedCandidate"];
  const quote = (value) => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  const csvRows = rows.map((row) => headers.map((key) => quote(row[key])).join(","));
  await fs.writeFile(csvPath, [headers.map(quote).join(","), ...csvRows].join("\r\n") + "\r\n");
  return { jsonPath, csvPath };
}

async function applyRecords(records, venues = []) {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") throw new Error("USAA writes are restricted to ASFinder-Dev");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
  const Shoot = mongoose.models.USAAEventV2 || mongoose.model("USAAEventV2", ShootV2Schema);
  const Venue = mongoose.models.USAAEventVenueV2 || mongoose.model("USAAEventVenueV2", VenueV2Schema);
  let written = 0;
  const venueWrites = { inserted: 0, updated: 0, skipped: 0, failed: 0 };
  try {
    for (const candidate of venues) {
      const result = await insertOnly(Venue, { venueId: candidate.venueId }, candidate, "Venue");
      venueWrites[result.status || (result.inserted ? "inserted" : result.needsReview ? "failed" : "skipped")]++;
    }
    for (const record of records) {
      const candidate = record.normalizedCandidate;
      const venue = await Venue.findOne({ venueId: candidate.venueId }).lean();
      if (!venue) {
        record.status = "needs_review";
        record.reasons = [...(record.reasons || []), "Canonical host Venue and its own location must be source-confirmed before applying this Shoot"];
        record.applyRejected = true;
        continue;
      }
      const result = await insertOnly(Shoot, { shootId: candidate.shootId }, candidate, "Shoot");
      if (result.inserted) written++;
    }
  } finally { await mongoose.disconnect(); }
  return written;
}

export async function scrapeUsaa({
  apply = process.argv.includes("--apply"),
  now = new Date(),
  skipUncachedGeocoding = process.env.USAA_PREVIEW_SKIP_UNCACHED_GEOCODING === "1",
} = {}) {
  if (apply && skipUncachedGeocoding) throw new Error("USAA cached-only geocoding is preview-only and cannot be used with --apply");
  const fetched = await fetchCalendar();
  const parsed = normalizeUsaaPages(fetched.pages, { now }), today = localDateOnly(now);
  const active = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) >= today);
  const expired = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) < today).map((record) => ({ ...record, status: "discarded", reasons: ["Event has ended"] }));
  const reviewRecords = [...parsed.reviewRecords, ...active.filter((record) => record.status !== "valid")];
  let validRecords = active.filter((record) => record.status === "valid");
  let venueRecords = [...new Map(active.map(record => record.venueCandidate).filter(Boolean).map(venue => [venue.venueId, venue])).values()];
  for (const record of active.filter(record => !record.venueCandidate)) {
    if (!record.reasons.includes("Venue name, city, and state are required to derive venueId")) record.reasons.push("Venue name, city, and state are required to derive venueId");
  }
  // Geocode source-confirmed physical event locations for review candidates too.
  // Missing organizer identity must not prevent the location from being normalized.
  const locationCandidates = active.filter((record) => record.normalizedCandidate.eventLocation);
  const located = await geocodeShootLocations(locationCandidates, { skipUncachedGeocoding });
  const locationFailures = new Map(located.review.map((record) => [
    record.normalizedCandidate?.source?.url,
    record.reasons?.at(-1),
  ]));
  for (const record of reviewRecords) {
    const failure = locationFailures.get(record.normalizedCandidate?.source?.url);
    if (failure && !record.reasons.includes(failure)) record.reasons.push(failure);
  }
  reviewRecords.push(...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const venueLocated = await geocodeVenueLocations(venueRecords);
  const processedVenues = processVenueCollections(venueLocated.ready, venueLocated.review);
  venueRecords = processedVenues.validRecords;
  reviewRecords.push(...processedVenues.reviewRecords);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let written = 0;
  if (apply && (validRecords.length || venueRecords.length)) {
    written = await applyRecords(validRecords, venueRecords);
  }
  if (apply) {
    const rejected = validRecords.filter(record => record.applyRejected);
    validRecords.splice(0, validRecords.length, ...validRecords.filter(record => !record.applyRejected));
    reviewRecords.push(...rejected);
  }
  const report = {
    scraperName: "USAA-Events-V2", sourceUrl: SOURCE_URL, runTimestamp: now.toISOString(), databaseTarget: "ASFinder-Dev", apply,
    geocodingMode: skipUncachedGeocoding ? "cached_only_preview" : "normal",
    counts: { calendarRows: fetched.calendarRows, scanned: parsed.candidates.length + parsed.reviewRecords.length + parsed.discardedRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processed.destinationReviewRecords.length, discarded: parsed.discardedRecords.length + expired.length + processed.expiredRecords.length, expired: expired.length + processed.expiredRecords.length, written, venuesWritten: venueWrites.inserted + venueWrites.updated, venueWrites },
    validRecords: validRecords.map((record) => record.normalizedCandidate), venueRecords, reviewRecords, destinationReviewRecords: processed.destinationReviewRecords,
    discardedRecords: [...parsed.discardedRecords, ...expired, ...processed.expiredRecords],
  };
  const reports = await writeReports(report);
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  scrapeUsaa().catch((error) => { console.error("USAA V2 scraper failed: " + error.message); process.exitCode = 1; });
}
