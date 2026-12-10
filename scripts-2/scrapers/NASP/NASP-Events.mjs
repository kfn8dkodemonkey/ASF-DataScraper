import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { structuralId, structuralVenueId, insertOnly, assignMultiLocationIds } from "../../insert-only.mjs";
import { localDateOnly } from "../../shoot-expiration.mjs";
import { fileURLToPath } from "node:url";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import { SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { geocodeShootLocations, geocodeVenueLocations } from "../../location-utils.mjs";
import { applyEventClassification, moveInvalidCandidatesToReview } from "../../candidate-validator.mjs";
import { processShootCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://nasptournaments.org/TournamentExplorer.aspx";
const ORGANIZATION_URL = "https://www.naspschools.org/";
const SOURCE_NAME = "NASP Tournament Explorer";
const ASSOCIATION_ID = "NASP";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const STATES = Object.freeze({ AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming" });
const clean = value => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();

function parseDate(value) {
  const text = clean(value);
  const mdy = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  const named = text.match(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2}),?\s+(\d{4})\b/i);
  let year, month, day;
  if (mdy) [, month, day, year] = mdy.map(Number);
  else if (named) { month = new Date(`${named[1]} 1, 2000`).getMonth() + 1; day = Number(named[2]); year = Number(named[3]); }
  else return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.toISOString().slice(0, 10) : null;
}

function parseAddress(value) {
  const parts = clean(value).split(",").map(clean).filter(Boolean);
  if (parts.length < 2) return null;
  const last = parts.at(-1);
  const stateZip = last.match(/\b([A-Z]{2})\s+(\d{5}(?:-\d{4})?)\b/i);
  const zip = stateZip?.[2] || last.match(/\b\d{5}(?:-\d{4})?\b/)?.[0] || null;
  const statePart = stateZip ? stateZip[1] : zip ? parts.at(-2) : last;
  const city = zip && !stateZip ? parts.at(-3) : stateZip ? parts.at(-2) : parts.at(-2);
  const state = statePart?.match(/\b[A-Z]{2}\b/i)?.[0]?.toUpperCase() || null;
  if (!city || !state) return null;
  return { address: parts.slice(0, parts.indexOf(city)).join(", ") || null, city, state, zip };
}

function eventRows(html, pageUrl = SOURCE_URL) {
  const $ = cheerio.load(html), rows = [];
  $("a[href]").each((_, element) => {
    const link = $(element), href = link.attr("href"), linkText = clean(link.text());
    if (!href || /^javascript:/i.test(href) || !linkText || /^(?:click for|image\b)/i.test(linkText)) return;
    let card = link.parent(), cardText = "";
    for (let depth = 0; depth < 5 && card.length; depth++, card = card.parent()) {
      const candidate = clean(card.text());
      if (/\b\d{1,2}\/\d{1,2}\/\d{4}\b/.test(candidate) || /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}\b/i.test(candidate)) { cardText = candidate; break; }
    }
    const dateMatches = [...cardText.matchAll(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+\d{4}\b|\b\d{1,2}\/\d{1,2}\/\d{4}\b/gi)].map(match => parseDate(match[0])).filter(Boolean);
    if (!cardText || !dateMatches.length) return;
    const stateEntry = Object.entries(STATES).find(([, name]) => new RegExp(`\\b${name}\\b`, "i").test(cardText));
    const state = stateEntry?.[0] || null;
    const stateName = stateEntry?.[1];
    const statePosition = stateName ? cardText.search(new RegExp(`\\b${stateName}\\s+United States\\b`, "i")) : -1;
    let city = statePosition >= 0 ? cardText.slice(0, statePosition).trim() : "";
    if (city.toLowerCase().startsWith(linkText.toLowerCase())) city = city.slice(linkText.length);
    city = clean(city
      .replace(/\b(?:Land-Based Tournament|Virtual Tournament|SAVE THE DATE|Click For Registration|Click For Info|JROTC|10\s*\/\s*15\s*Meter Range|10\s*Meter Only Range|3D Range|10\s*\/\s*15\s+Bullseye|10\/15 Bullseye)\b/gi, " ")
      .replace(/\b(?:Image|Bullseye|3D)\b/gi, " "));
    const eventLocation = state && city && city.length <= 60 ? { name: null, address: null, city, state, zip: null, lat: null, lng: null } : null;
    rows.push({ sourceUrl: new URL(href, pageUrl).toString(), text: cardText, cells: dateMatches, linkText, eventLocation });
  });
  return rows;
}

export function parseEventDetail(html, fallbackLocation = null) {
  const $ = cheerio.load(html);
  $("script,style,noscript,nav,footer").remove();
  const body = clean($("body").text());
  const text = selector => clean($(selector).first().text());
  const title = text("#ctl00_ContentPlaceHolder1_Label_title")
    || text("#ctl00_ContentPlaceHolder1_Label_event_name")
    || clean($("h1").first().text())
    || clean($("meta[property='og:title']").attr("content"))
    || null;
  const detailStart = parseDate(text("#ctl00_ContentPlaceHolder1_Label_start_date"));
  const detailEnd = parseDate(text("#ctl00_ContentPlaceHolder1_Label_end_date"));
  const scheduleText = text("#ctl00_ContentPlaceHolder1_Label_tournament_dates_no_logo")
    || body.match(/(?:Tournament Dates?|Dates)\s+\d{1,2}\/\d{1,2}\/\d{4}(?:(?:\s*[-–]\s*|\s+)\d{1,2}\/\d{1,2}\/\d{4})?/i)?.[0]
    || "";
  const scheduleDates = [...scheduleText.matchAll(/\d{1,2}\/\d{1,2}\/\d{4}/g)].map(match => parseDate(match[0])).filter(Boolean);
  const date = detailStart || scheduleDates[0] || null;
  const endDate = detailEnd || scheduleDates[1] || date;

  // Use the event's own main site card. Later text can list other facilities
  // in the same city and must not replace this event-specific location.
  const sitePanel = $("#ctl00_ContentPlaceHolder1_Panel_site_info").first();
  const field = (root, suffix) => clean(root.find("[id$='_" + suffix + "']").first().text()) || null;
  const firstSite = sitePanel.find("[id*='DataList1_ctl00']").length > 0;
  let siteName = firstSite ? field(sitePanel, "DESCRIPTIONLabel") : null;
  let street = firstSite ? field(sitePanel, "STREET_1Label") : null;
  const street2 = firstSite ? field(sitePanel, "STREET_2Label") : null;
  if (street2) street = [street, street2].filter(Boolean).join(", ");
  let city = firstSite ? field(sitePanel, "CITYLabel") : null;
  let state = firstSite ? field(sitePanel, "STATELabel") : null;
  let zip = firstSite ? field(sitePanel, "ZIPLabel") || field(sitePanel, "ZIP_CODELabel") || [...sitePanel.text().matchAll(/\b\d{5}(?:-\d{4})?\b/g)].at(-1)?.[0] || null : null;

  // Save-the-date pages expose named location fields and a map link carrying
  // the address. Virtual events intentionally have no physical location.
  if (!siteName) siteName = text("#ctl00_ContentPlaceHolder1_Label_location_name") || null;
  if (!city) city = text("#ctl00_ContentPlaceHolder1_Label_city") || null;
  if (!state) state = text("#ctl00_ContentPlaceHolder1_Label_state") || null;
  if (!street || !zip) {
    const mapHref = $("a").filter((_, element) => /Google Directions/i.test(clean($(element).text()))).first().attr("href");
    let mapQuery = null;
    try { mapQuery = new URL(mapHref).searchParams.get("q"); } catch { /* no source map address */ }
    if (mapQuery) {
      const normalized = clean(mapQuery.replace(/\bUS\b$/i, ""));
      const zipMatch = [...normalized.matchAll(/\b(\d{5}(?:-\d{4})?)\b/g)].at(-1);
      zip = zip || zipMatch?.[1] || null;
      const cityPattern = city && state
        ? new RegExp("\\s+" + clean(city).replace(/[.*+?^$()|[\]\\]/g, "\\$&") + "\\s+" + clean(state).replace(/[.*+?^$()|[\]\\]/g, "\\$&") + "\\s+\\d{5}(?:-\\d{4})?$", "i")
        : /\s+[\p{L}][\p{L} .'-]+\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?$/iu;
      const tail = normalized.match(cityPattern);
      if (tail) street = street || normalized.slice(0, tail.index).trim() || null;
    }
  }
  const isVirtual = /\bvirtual\b|on-line charity archery tournament|completed at your school/i.test((title || "") + " " + body);
  const eventLocation = siteName && city && state
    ? { name: siteName, address: street && city && state ? street + ", " + city + ", " + state + (zip ? " " + zip : "") : null, city, state, zip, lat: null, lng: null }
    : fallbackLocation?.city && fallbackLocation?.state && !isVirtual
      ? { ...fallbackLocation, name: fallbackLocation.name || null }
      : null;

  const explicitHost = body.match(/(?:Hosted by|Host|Organizer)\s*:\s*(.{2,120}?)(?=\s*(?:General Information|Tournament Contacts|Event Overview|Organizer Address|Host Address|Address|$))/i)?.[1];
  const host = clean(explicitHost || "") || null;
  const hostAddressText = body.match(/(?:Organizer Address|Host Address)\s*:?\s*(.*?)(?=\s*(?:Tournament Contacts|General Information|Event Overview|$))/i)?.[1] || "";
  const hostLocation = hostAddressText ? parseAddress(hostAddressText) : null;
  return { title, host, hostLocation, eventLocation, isVirtual, date, endDate, canceled: /\b(?:has been )?canceled\b/i.test(body) };
}

function diagnosticsFor(record, details, sourceId) {
  const diagnostics = [];
  if (record.fetchError) diagnostics.push({ code: "detail_unavailable", message: `Detail page unavailable: ${record.fetchError}` });
  else if (!record.html) diagnostics.push({ code: "detail_not_fetched", message: "Detail page was not fetched" });
  else if (!details.title && !details.eventLocation) diagnostics.push({ code: "detail_parse_incomplete", message: "Detail page fetched but event title/location fields were not parsed" });
  if (!sourceId) diagnostics.push({ code: "missing_source_id", message: "Source page does not expose a stable tournament ID; no ID was fabricated" });
  if (!details.host) diagnostics.push({ code: "organizer_unknown", message: details.eventLocation?.name
    ? "Physical site identified but organizer unknown" : "No explicit organizer provided" });
  if (details.host && !details.hostLocation) diagnostics.push({ code: "organizer_location_missing", message: "Explicit organizer found, but organizer Venue location is not source-confirmed" });
  const location = details.eventLocation || record.eventLocation;
  if (!location?.city || !location?.state) diagnostics.push({ code: "location_missing", message: "Physical event location information is missing" });
  return diagnostics;
}

export function normalizeNaspEvents(records, { now = new Date() } = {}) {
  const candidates = [], reviewRecords = [], discardedRecords = [], seen = new Set();
  for (const record of records) {
    if (seen.has(record.sourceUrl)) continue;
    seen.add(record.sourceUrl);
    const details = record.html ? parseEventDetail(record.html, record.eventLocation) : {};
    const url = new URL(record.sourceUrl), sourceId = url.searchParams.get("tid") || url.searchParams.get("elid") || null;
    if (details.canceled || /\bCanceled\b/i.test(record.text)) {
      discardedRecords.push({ status: "discarded", sourceUrl: record.sourceUrl, sourceId, raw: record, reasons: ["Tournament is marked canceled by NASP"] });
      continue;
    }
    const title = details.title || record.linkText || record.cells.find(value => !parseDate(value)) || null;
    const dateValues = record.cells.map(value => parseDate(value) || value).filter(value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value));
    const date = details.date || dateValues[0] || null, endDate = details.endDate || dateValues[1] || date;
    if (!title) {
      discardedRecords.push({ status: "discarded", sourceUrl: record.sourceUrl, sourceId, raw: record, reasons: ["Missing tournament title"] });
      continue;
    }
    if (!date || !endDate || endDate < date) {
      const normalizedCandidate = { isVerified: false, isLeague: false, shootId: null, sname: title, venueId: null, date, endDate, eventLocation: details.eventLocation || record.eventLocation || null, group: null, sanctioningAssociationIds: [ASSOCIATION_ID], source: { name: SOURCE_NAME, url: record.sourceUrl, externalId: sourceId, relatedUrls: [ORGANIZATION_URL, SOURCE_URL], lastSeenAt: now } };
      applyEventClassification(normalizedCandidate);
      reviewRecords.push({ status: "needs_review", sourceUrl: record.sourceUrl, sourceId, raw: { cells: record.cells, text: record.text }, reasons: ["Missing or invalid event date range"], diagnostics: diagnosticsFor(record, details, sourceId), detailStatus: record.detailStatus || (record.html ? "fetched" : record.fetchError ? "unavailable" : "not_fetched"), detailParseStatus: record.html ? (details.title || details.eventLocation ? "parsed" : "incomplete") : "not_available", normalizedCandidate });
      continue;
    }
    const reasons = [];
    const eventLocation = details.eventLocation || record.eventLocation || null;
    const loc = eventLocation || {};
    const venueName = details.host || null;
    const hostLocation = details.hostLocation || null;
    if (!venueName) reasons.push("Source does not explicitly identify a host or organizer");
    else if (eventLocation?.name) reasons.push("Physical site is identified but organizing Venue is unknown");
    if (venueName && !hostLocation) reasons.push("Explicit host is present but its own Venue city and state are unavailable");
    const venueId = venueName && hostLocation ? structuralVenueId(venueName, hostLocation.city || "", hostLocation.state || "") : null;
    const diagnostics = diagnosticsFor(record, details, sourceId);
    if (!sourceId) reasons.push("Source page does not expose a stable tournament ID");
    if (!eventLocation?.city || !eventLocation?.state) reasons.push("Source does not provide confirmed physical event location city and state");
    const normalizedCandidate = {
      isVerified: false, shootId: venueId ? structuralId(title || "Event", date, venueId) : null, sname: title,
      venueId, date, endDate,
      isLeague: false,
      eventLocation: eventLocation || null, group: null,
      // This source is NASP's official tournament explorer. Import still checks
      // that the canonical Association.orgId exists in the catalog.
      sanctioningAssociationIds: [ASSOCIATION_ID],
      source: { name: SOURCE_NAME, url: record.sourceUrl, externalId: sourceId, relatedUrls: [ORGANIZATION_URL, SOURCE_URL], lastSeenAt: now },
    };
    if (!normalizedCandidate.venueId) reasons.push("Venue name, city, and state are required to derive venueId");
    if (!normalizedCandidate.shootId) reasons.push("Event name, date, and venueId are required to derive shootId");
    applyEventClassification(normalizedCandidate);
    candidates.push({ status: reasons.length ? "needs_review" : "valid", reasons, diagnostics, detailStatus: record.detailStatus || (record.html ? "fetched" : record.fetchError ? "unavailable" : "not_fetched"), detailParseStatus: record.html ? (details.title || details.eventLocation ? "parsed" : "incomplete") : "not_available", sourceUrl: record.sourceUrl, sourceId, hostName: venueName, venueLocation: hostLocation, raw: { cells: record.cells, text: record.text }, details: { title, date, endDate, eventLocation, isVirtual: details.isVirtual === true }, normalizedCandidate });
  }
  return { candidates, reviewRecords, discardedRecords };
}

async function fetchEvents() {
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" };
  const rows = [];
  for (const [stateCode, stateName] of Object.entries(STATES)) {
    console.log(`NASP calendar: fetching ${stateName} (${stateCode})`);
    const stateUrl = `${SOURCE_URL}?cn=US&st=${stateCode}`;
    const response = await axios.get(stateUrl, { timeout: 30000, headers });
    rows.push(...eventRows(String(response.data), stateUrl).map(row => ({ ...row, stateName })));
  }
  const uniqueRows = [...new Map(rows.map(row => [row.sourceUrl, row])).values()];
  const today = localDateOnly();
  const pages = uniqueRows.map(row => ({ ...row, html: null, detailStatus: "not_requested_expired_or_canceled" }));
  const toFetch = uniqueRows.map((row, index) => ({ row, index })).filter(({ row }) =>
    row.cells[0] >= today && !/\bCanceled\b/i.test(row.text));
  let cursor = 0;
  let detailFetched = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (cursor < toFetch.length) {
      const { row, index } = toFetch[cursor++];
      try {
        const detail = await axios.get(row.sourceUrl, { timeout: 20000, headers });
        pages[index] = { ...row, html: String(detail.data), detailStatus: "fetched" };
      } catch (error) {
        pages[index] = { ...row, html: null, fetchError: error.message, detailStatus: "unavailable" };
      }
      detailFetched++;
      if (detailFetched % 50 === 0 || detailFetched === toFetch.length) console.log(`NASP tournament details: ${detailFetched}/${toFetch.length}`);
    }
  }));
  return { pages, calendarRows: rows.length };
}

async function writeReports(report) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = report.runTimestamp.replace(/[:.]/g, "-"), jsonPath = path.join(REPORT_DIR, `nasp-events-review-${stamp}.json`), csvPath = path.join(REPORT_DIR, `nasp-events-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
  const rows = [...report.reviewRecords, ...report.discardedRecords], headers = ["status", "sourceUrl", "sourceId", "detailStatus", "detailParseStatus", "diagnostics", "reasons", "raw", "details", "normalizedCandidate"];
  const quote = value => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  await fs.writeFile(csvPath, [headers.map(quote).join(","), ...rows.map(row => headers.map(key => quote(row[key])).join(","))].join("\r\n") + "\r\n");
  return { jsonPath, csvPath };
}

async function applyRecords(records) {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") throw new Error("NASP writes are restricted to ASFinder-Dev");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
  const Shoot = mongoose.models.NaspShootV2 || mongoose.model("NaspShootV2", ShootV2Schema);
  let written = 0;
  try {
    const association = await mongoose.connection.collection("organizations").findOne({ orgId: ASSOCIATION_ID, organizationType: "Association" });
    if (!association) throw new Error("Association catalog is missing canonical orgId NASP; no records were written");
    for (const record of records) {
      const candidate = record.normalizedCandidate;
      const venue = await mongoose.connection.collection("venues").findOne({ venueId: candidate.venueId });
      if (!venue) {
        record.status = "needs_review";
        record.reasons = [...(record.reasons || []), "Canonical host Venue must already exist; event data cannot create a Venue"];
        record.applyRejected = true;
        continue;
      }
      const result = await insertOnly(Shoot, { shootId: candidate.shootId }, candidate, "Shoot");
      if (result.inserted) written++;
    }
  } finally { await mongoose.disconnect(); }
  return written;
}

async function assertAssociationAvailable() {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") throw new Error("NASP writes are restricted to ASFinder-Dev");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
  try {
    const association = await mongoose.connection.collection("organizations").findOne({ orgId: ASSOCIATION_ID, organizationType: "Association" }, { projection: { orgId: 1, organizationType: 1 } });
    if (!association) throw new Error("Association catalog is missing canonical orgId NASP; no records were written");
  } finally {
    await mongoose.disconnect();
  }
}

export async function scrapeNaspEvents({
  apply = process.argv.includes("--apply"),
  now = new Date(),
  skipUncachedGeocoding = process.env.NASP_PREVIEW_SKIP_UNCACHED_GEOCODING === "1",
} = {}) {
  if (apply && skipUncachedGeocoding) throw new Error("NASP cached-only geocoding is preview-only and cannot be used with --apply");
  console.log("NASP: collecting calendar rows and tournament detail pages");
  const fetched = await fetchEvents(), parsed = normalizeNaspEvents(fetched.pages, { now }), today = localDateOnly(now);
  console.log(`NASP: parsed ${parsed.candidates.length} candidates; preparing geocoding`);
  const active = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) >= today);
  const expired = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) < today).map(record => ({ ...record, status: "discarded", reasons: ["Event has ended"] }));
  const reviewRecords = [...parsed.reviewRecords];
  let validRecords = active.filter(record => record.status === "valid");
  let located;
  if (skipUncachedGeocoding) {
    // In cached-only preview, enrich review candidates with any coordinates
    // already in the local cache, while preserving their review status.
    located = await geocodeShootLocations(active, { skipUncachedGeocoding: true });
    validRecords = located.ready.filter(record => record.status === "valid");
    reviewRecords.push(...located.ready.filter(record => record.status !== "valid"), ...located.review);
    located = { review: [] };
  } else {
    reviewRecords.push(...active.filter(record => record.status !== "valid"));
    located = await geocodeShootLocations(validRecords);
    validRecords = located.ready;
  }
  const venueLocated = await geocodeVenueLocations(validRecords.map(record => ({ ...record, location: record.venueLocation })), { skipUncachedGeocoding });
  validRecords = venueLocated.ready.map(record => ({ ...record, venueLocation: record.location }));
  const geocodeReviews = [...located.review, ...venueLocated.review].map(record => ({
    ...record,
    diagnostics: [...(record.diagnostics || []), { code: "geocoding_failure", message: (record.reasons || []).find(reason => /geocod/i.test(reason)) || "Location geocoding failed" }],
  }));
  reviewRecords.push(...geocodeReviews, ...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let written = 0;
  if (apply && validRecords.length) {
    await assertAssociationAvailable();
    written = await applyRecords(validRecords);
  }
  if (apply) {
    const rejected = validRecords.filter(record => record.applyRejected);
    validRecords.splice(0, validRecords.length, ...validRecords.filter(record => !record.applyRejected));
    reviewRecords.push(...rejected);
  }
  const report = { scraperName: "NASP-Events-V2", sourceUrl: SOURCE_URL, runTimestamp: now.toISOString(), databaseTarget: "ASFinder-Dev", apply, geocodingMode: skipUncachedGeocoding ? "cached_only_preview" : "normal",
    counts: { calendarRows: fetched.calendarRows, scanned: parsed.candidates.length + parsed.reviewRecords.length + parsed.discardedRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processed.destinationReviewRecords.length, discarded: parsed.discardedRecords.length + expired.length + processed.expiredRecords.length, expired: expired.length + processed.expiredRecords.length, written },
    validRecords: validRecords.map(record => record.normalizedCandidate), reviewRecords, destinationReviewRecords: processed.destinationReviewRecords, discardedRecords: [...parsed.discardedRecords, ...expired, ...processed.expiredRecords] };
  const reports = await writeReports(report);
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  scrapeNaspEvents().catch(error => { console.error(`NASP V2 scraper failed: ${error.message}`); process.exitCode = 1; });
}
