import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { structuralId, structuralShootId, structuralVenueId, insertOnly, assignMultiLocationIds } from "../../insert-only.mjs";
import { localDateOnly } from "../../shoot-expiration.mjs";
import { fileURLToPath } from "node:url";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import VenueV2Schema from "../../models/VenueV2Schema.mjs";
import { SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { geocodeShootLocations } from "../../location-utils.mjs";
import { moveInvalidCandidatesToReview } from "../../candidate-validator.mjs";
import { processShootCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://www.utaharchery.org/event-calendar";
const SOURCE_NAME = "Utah Archery Association Event Calendar";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
const slug = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const stableNumber = (value) => Math.abs([...value].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 0));

function parseDate(value) {
  const match = clean(value).match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})\b/i);
  if (!match) return null;
  const parsed = new Date(`${match[1]} ${match[2]}, ${match[3]} UTC`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

export function parseUaaDetail(html, url) {
  const $ = cheerio.load(html);
  $("script,style,noscript,nav,footer").remove();
  const metaTitle = $("meta[property='og:title']").attr("content") || "";
  const title = clean($(".eventitem-title").first().text()) || $("h1").toArray().map((element) => clean($(element).text())).find(Boolean) || clean(metaTitle.replace(/\s*[—|:-]\s*Utah Archery Association\s*$/i, "")) || null;
  const body = clean($("body").text());
  const dateText = clean($(".eventitem-meta-date").text()) || body;
  const dates = [...dateText.matchAll(/(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4}/gi)]
    .map(([value]) => parseDate(value)).filter(Boolean).sort();
  const pathDate = url.match(/event-calendar\/(\d{4})\/(\d{1,2})\/(\d{1,2})\//);
  const fallback = pathDate ? new Date(Date.UTC(+pathDate[1], +pathDate[2] - 1, +pathDate[3])).toISOString().slice(0, 10) : null;
  const addressText = $(".eventitem-meta-address").text();
  const addressLines = addressText.split(/[\n,]+/).map(clean)
    .filter((line) => line && !/^(?:Utah Archery Association|\(map\))$/i.test(line));
  const columnContent = $(".eventitem-column-content p").toArray().map((element) => clean($(element).text())).filter(Boolean);
  const columnLocation = clean($(".eventitem-column-content").text()) || null;
  // UAA event descriptions sometimes contain a standalone facility name.
  // Keep it as physical-site evidence, never as organizer evidence.
  const physicalSiteName = [...new Set(columnContent.length ? columnContent : [columnLocation])]
    .find((value) => value && value.length <= 120 && !/[.!?]/.test(value)
      && /\b(?:archery|range|bowmen|shooting center|shooting centre)\b/i.test(value)) || null;
  const stateIndex = addressLines.findIndex((line) => /^[A-Z]{2}$/.test(line));
  const cityState = stateIndex > 0 && /^[A-Z]{2}$/.test(addressLines[stateIndex])
    ? [addressLines[stateIndex - 1], addressLines[stateIndex]]
    : null;
  const siteName = cityState && stateIndex > 1 ? addressLines[stateIndex - 2] : null;
  const locationLine = clean(addressText) || columnLocation;
  const host = body.match(/(?:Host|Organizer|Presented by)\s*:?\s*([^|.]{2,100})/i)?.[1];
  return {
    title, date: dates[0] || fallback, endDate: dates.at(-1) || fallback,
    hostName: clean(host) || null, locationLine, physicalSiteName,
    eventLocation: cityState && siteName ? { name: siteName, address: null, city: clean(cityState[0]), state: cityState[1], zip: null,  } : null,
  };
}

export function normalizeUaaPages(pages, { now = new Date() } = {}) {
  const candidates = [], reviewRecords = [], discardedRecords = [], seen = new Set();
  for (const { url, html } of pages) {
    if (seen.has(url)) continue;
    seen.add(url);
    const detail = parseUaaDetail(html, url);
    const sourceId = url.match(/event-calendar\/(\d{4}\/\d{1,2}\/\d{1,2}\/[^/?#]+)/)?.[1] || null;
    if (!detail.title) {
      discardedRecords.push({ status: "discarded", sourceUrl: url, sourceId, raw: { title: detail.title, locationLine: detail.locationLine, physicalSiteName: detail.physicalSiteName }, reasons: ["Missing event title"] });
      continue;
    }
    if (!detail.date) {
      reviewRecords.push({ status: "needs_review", sourceUrl: url, sourceId, raw: { title: detail.title, locationLine: detail.locationLine, physicalSiteName: detail.physicalSiteName }, reasons: ["Missing or invalid event date"], normalizedCandidate: { isVerified: false, shootId: null, sname: detail.title, venueId: null, date: detail.date, endDate: detail.endDate, isDestination: false, eventLocation: null, sanctioningAssociationIds: [], source: { name: SOURCE_NAME, url, externalId: sourceId, relatedUrls: [SOURCE_URL], lastSeenAt: now } } });
      continue;
    }
    const reasons = [];
    if (!detail.hostName) reasons.push("Source does not explicitly identify an organizing Venue");
    if (!detail.eventLocation) reasons.push(detail.physicalSiteName
      ? "Physical site name is identified, but address, city, state, and geocoded coordinates are incomplete"
      : "Physical site, city, and state are not all explicit");
    const site = detail.eventLocation || {};
    const venueName = detail.hostName || "Unknown Venue";
    const venueId = detail.hostName ? structuralVenueId(detail.hostName, site.city || "", site.state || "") : null;
    if (!venueId) reasons.push("Venue name, city, and state are required to derive venueId");
    if (!detail.title || !detail.date || !venueId) reasons.push("Event name, date, and venueId are required to derive shootId");
    candidates.push({
      status: reasons.length ? "needs_review" : "valid", reasons, hostName: detail.hostName,
      physicalSiteName: detail.physicalSiteName, rawLocation: detail.locationLine,
      normalizedCandidate: {
        isVerified: false, shootId: venueId ? structuralId(detail.title || "Event", detail.date, venueId) : null, sname: detail.title, venueId, date: detail.date, endDate: detail.endDate,
        isDestination: false,
        eventLocation: detail.eventLocation || null, group: null,
        // Calendar publication alone does not confirm an Association sanction.
        sanctioningAssociationIds: [],
        source: { name: SOURCE_NAME, url, externalId: sourceId, relatedUrls: [SOURCE_URL], lastSeenAt: now },
      },
    });
    if (!sourceId) candidates.at(-1).reasons.push("Event page has no stable event permalink ID");
  }
  return { candidates, reviewRecords, discardedRecords };
}

async function fetchPages() {
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" };
  const calendarUrls = [SOURCE_URL];
  const today = new Date();
  for (let offset = 0; offset < 12; offset++) {
    const month = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1));
    calendarUrls.push(`${SOURCE_URL}?view=calendar&month=${String(month.getUTCMonth() + 1).padStart(2, "0")}-${month.getUTCFullYear()}`);
  }
  const urls = new Set();
  let calendarPagesFetched = 0;
  for (const calendarUrl of calendarUrls) {
    const jsonUrl = new URL(calendarUrl);
    jsonUrl.searchParams.set("format", "json-pretty");
    const response = await axios.get(jsonUrl.toString(), { timeout: 30000, headers });
    calendarPagesFetched++;
    const previousUrlCount = urls.size;
    const addEventPath = (value) => {
      if (typeof value !== "string") return;
      const eventPath = value.match(/\/event-calendar\/\d{4}\/\d{1,2}\/\d{1,2}\/[^/?#"\\]+/);
      if (eventPath) urls.add(new URL(eventPath[0], SOURCE_URL).toString());
    };
    const walkJson = (value) => {
      if (typeof value === "string") { addEventPath(value); return; }
      if (Array.isArray(value)) { for (const item of value) walkJson(item); return; }
      if (value && typeof value === "object") for (const item of Object.values(value)) walkJson(item);
    };
    let jsonData = response.data;
    if (typeof jsonData === "string") {
      try { jsonData = JSON.parse(jsonData); } catch { jsonData = null; }
    }
    if (jsonData && typeof jsonData === "object") walkJson(jsonData);
    if (urls.size === previousUrlCount) {
      const htmlResponse = await axios.get(calendarUrl, { timeout: 30000, headers });
      const $ = cheerio.load(htmlResponse.data);
      $("a[href]").each((_, element) => addEventPath($(element).attr("href") || ""));
    }
  }
  const pages = [];
  for (const url of urls) {
    const detail = await axios.get(url, { timeout: 20000, headers });
    pages.push({ url, html: String(detail.data) });
  }
  return { pages, calendarPagesFetched, eventLinksFound: urls.size };
}

async function writeReports(report) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = report.runTimestamp.replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, `uaa-events-review-${stamp}.json`);
  const csvPath = path.join(REPORT_DIR, `uaa-events-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
  const rows = [...report.reviewRecords, ...report.discardedRecords];
  const headers = ["status", "sourceUrl", "sourceId", "reasons", "hostName", "physicalSiteName", "rawLocation", "normalizedCandidate", "raw"];
  const quote = (value) => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  const csvRows = rows.map((row) => headers.map((key) => quote(key === "sourceId" ? row.normalizedCandidate?.source?.externalId || row.sourceId : key === "sourceUrl" ? row.normalizedCandidate?.source?.url || row.sourceUrl : row[key])).join(","));
  await fs.writeFile(csvPath, [headers.map(quote).join(","), ...csvRows].join("\r\n") + "\r\n");
  return { jsonPath, csvPath };
}

async function applyRecords(records) {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") throw new Error("UAA writes are restricted to ASFinder-Dev");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
  const Shoot = mongoose.models.UAAShootV2 || mongoose.model("UAAShootV2", ShootV2Schema);
  const Venue = mongoose.models.UAAVenueV2 || mongoose.model("UAAVenueV2", VenueV2Schema);
  let written = 0;
  try {
    for (const record of records) {
      const candidate = record.normalizedCandidate;
      const venue = await Venue.findOne({ venueId: candidate.venueId }).lean();
      if (!venue) {
        record.status = "needs_review";
        record.reasons = [...(record.reasons || []), "Canonical host Venue and its own location must be source-confirmed before applying this Shoot"];
        continue;
      }
      const result = await insertOnly(Shoot, { shootId: candidate.shootId }, candidate, "Shoot");
      if (result.inserted) written++;
    }
  } finally { await mongoose.disconnect(); }
  return written;
}

export async function scrapeUaa({ apply = process.argv.includes("--apply"), now = new Date() } = {}) {
  const fetched = await fetchPages();
  const parsed = normalizeUaaPages(fetched.pages, { now }), today = localDateOnly(now);
  const active = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) >= today);
  const expired = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) < today).map((record) => ({ ...record, status: "discarded", reasons: ["Event has ended"] }));
  const reviewRecords = [...parsed.reviewRecords, ...active.filter((record) => record.status !== "valid")];
  let validRecords = active.filter((record) => record.status === "valid");
  const located = await geocodeShootLocations(validRecords);
  validRecords.splice(0, validRecords.length, ...located.ready);
  reviewRecords.push(...located.review, ...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let written = 0;
  if (apply && validRecords.length) {
    written = await applyRecords(validRecords);
  }
  const report = {
    scraperName: "UAA-Events-V2", sourceUrl: SOURCE_URL, runTimestamp: now.toISOString(), databaseTarget: "ASFinder-Dev", apply,
    counts: { calendarPagesFetched: fetched.calendarPagesFetched, eventLinksFound: fetched.eventLinksFound, scanned: parsed.candidates.length + parsed.reviewRecords.length + parsed.discardedRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processed.destinationReviewRecords.length, discarded: parsed.discardedRecords.length + expired.length + processed.expiredRecords.length, expired: expired.length + processed.expiredRecords.length, written },
    validRecords: validRecords.map((record) => record.normalizedCandidate), reviewRecords, destinationReviewRecords: processed.destinationReviewRecords,
    discardedRecords: [...parsed.discardedRecords, ...expired, ...processed.expiredRecords],
  };
  const reports = await writeReports(report);
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  scrapeUaa().catch((error) => { console.error("UAA V2 scraper failed: " + error.message); process.exitCode = 1; });
}
