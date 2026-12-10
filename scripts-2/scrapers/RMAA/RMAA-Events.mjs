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

const SOURCE_URL = "https://rockymountainarcheryassociation.com/calendar";
const SOURCE_NAME = "Rocky Mountain Archery Association Calendar";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
const slug = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function eventLocation(candidate) {
  return candidate.eventLocation || null;
}

function sameSite(left, right) {
  const a = eventLocation(left), b = eventLocation(right);
  if (!a || !b) return true;
  return a.city?.toLowerCase() === b.city?.toLowerCase() && a.state?.toLowerCase() === b.state?.toLowerCase();
}

function parseDateRange(rawDate) {
  const value = clean(rawDate);
  const matches = [...value.matchAll(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/g)];
  if (!matches.length) return { startDate: null, endDate: null, ambiguous: false };
  const format = (match) => {
    let year = match[3];
    if (year.length === 2) year = "20" + year;
    return `${year}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`;
  };
  const startDate = format(matches[0]);
  const endDate = format(matches[1] || matches[0]);
  const valid = (date) => {
    const parsed = new Date(`${date}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  };
  if (!valid(startDate) || !valid(endDate) || endDate < startDate) {
    return { startDate: null, endDate: null, ambiguous: false };
  }
  return { startDate, endDate, ambiguous: /\bor\b/i.test(value) };
}

function parsePlace(raw) {
  const value = clean(raw);
  const match = value.match(/^(.+?),\s*([A-Z]{2})$/);
  return { name: value || null, city: match?.[1]?.trim() || null, state: match?.[2] || null };
}

function sectionName($, table) {
  let previous = $(table).prevAll("h1,h2,h3,h4").first().text();
  if (!previous) previous = $(table).parent().prevAll("h1,h2,h3,h4").first().text();
  return clean(previous);
}

export function normalizeRmaaCalendar(html, { now = new Date() } = {}) {
  const $ = cheerio.load(html);
  const candidates = [];
  const reviewRecords = [], discardedRecords = [];
  const tables = $("table").toArray();
  for (const [tableIndex, table] of tables.entries()) {
    const section = sectionName($, table);
    if (!/Target Series|3D Series/i.test(section)) continue;
    const rows = $(table).find("tr").toArray();
    for (const [rowIndex, row] of rows.entries()) {
      const cells = $(row).find("th,td").toArray().map((cell) => clean($(cell).text()));
      if (cells.length < 4 || /^(date)$/i.test(cells[0])) continue;
      const [rawDate, title, host, rawLocation] = cells;
      const sourceId = clean($(row).attr("data-event-id") || $(row).attr("data-id") || $(row).attr("id") || $(row).find("a[href]").map((_, link) => $(link).attr("href")).get()[0] || "") || null;
      const parsedDates = parseDateRange(rawDate);
      const place = parsePlace(rawLocation);
      if (!title) {
        discardedRecords.push({ status: "discarded", sourceUrl: SOURCE_URL, sourceId, reasons: ["Missing event title"], raw: { section, cells } });
        continue;
      }
      if (!parsedDates.startDate) {
        reviewRecords.push({ status: "needs_review", sourceUrl: SOURCE_URL, sourceId, reasons: ["Missing or invalid event date"], raw: { section, cells }, normalizedCandidate: { isVerified: false, shootId: null, sname: title, venueId: structuralVenueId(host, place.city || "", place.state || ""), date: null, endDate: null, isDestination: false, eventLocation: null, group: null, sanctioningAssociationIds: [], source: { name: SOURCE_NAME, url: SOURCE_URL, externalId: null, relatedUrls: [], lastSeenAt: now } } });
        continue;
      }
      const reasons = [];
      if (parsedDates.ambiguous) reasons.push("Schedule gives alternative dates (contains 'or'); exact event date is unknown");
      if (!host) reasons.push("Source listing does not identify a host organization");
      if (clean(rawLocation) && (!place.city || !place.state)) reasons.push("Provided physical event location could not be parsed into an unambiguous city and state");
      const venueName = host || "Unknown Venue";
      const venueId = host ? structuralVenueId(host, place.city || "", place.state || "") : null;
      const candidateLocation = place.city && place.state ? { name: place.name || title, address: null, city: place.city, state: place.state, zip: null, lat: null, lng: null } : null;
      const shootId = structuralId(title || "Event", parsedDates.startDate || "", venueId);
      if (!shootId) reasons.push("Could not form deterministic Shoot ID from event, date, and Venue source fields");
      const candidate = {
        shootId,
        sname: title,
        venueId,
        date: parsedDates.startDate,
        endDate: parsedDates.endDate,
        isDestination: false,
        eventLocation: candidateLocation,
        // Schedule section headings alone do not establish a V2 League or Series group.
        group: null,
        // Calendar publication alone does not establish a sanctioning relationship.
        sanctioningAssociationIds: [],
        source: { name: SOURCE_NAME, url: SOURCE_URL, externalId: sourceId, relatedUrls: [], lastSeenAt: now },
      };
      if (!candidate.venueId) reasons.push("Venue name, city, and state are required to derive venueId");
      if (!candidate.shootId) reasons.push("Event name, date, and venueId are required to derive shootId");
    candidates.push({ status: reasons.length ? "needs_review" : "valid", reasons, sourceId, sourceUrl: SOURCE_URL, normalizedCandidate: candidate, hostName: host || null, rawLocation: rawLocation || null, rawDate, raw: { section, cells } });
    }
  }
  return { candidates, reviewRecords, discardedRecords };
}

async function fetchCalendar() {
  const { data } = await axios.get(SOURCE_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; RMAA-V2-Scraper/1.0)" }, timeout: 30000 });
  return String(data);
}

async function writeReports(report) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = report.runTimestamp.replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, `rmaa-events-review-${stamp}.json`);
  const csvPath = path.join(REPORT_DIR, `rmaa-events-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
  const rows = [...report.reviewRecords, ...report.discardedRecords];
  const headers = ["status", "sourceUrl", "sourceId", "reasons", "rawDate", "rawLocation", "normalizedCandidate", "raw"];
  const quote = (value) => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  const csvRows = rows.map((row) => headers.map((key) => quote(key === "sourceId" ? row.normalizedCandidate?.source?.externalId || row.sourceId : key === "sourceUrl" ? row.normalizedCandidate?.source?.url || row.sourceUrl : row[key])).join(","));
  await fs.writeFile(csvPath, [headers.map(quote).join(","), ...csvRows].join("\r\n") + "\r\n");
  return { jsonPath, csvPath };
}

async function connectForApply() {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") throw new Error(`RMAA writes are restricted to ASFinder-Dev; configured target is ${SCRAPER_DATABASE_NAME}`);
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
  return {
    Shoot: mongoose.models.RMAAShootV2 || mongoose.model("RMAAShootV2", ShootV2Schema),
    Venue: mongoose.models.RMAAVenueV2 || mongoose.model("RMAAVenueV2", VenueV2Schema),
  };
}

export async function scrapeRmaaEvents({ applyRequested = process.argv.includes("--apply"), now = new Date() } = {}) {
  const parsed = normalizeRmaaCalendar(await fetchCalendar(), { now });
  const today = localDateOnly(now);
  const active = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) >= today);
  const expired = parsed.candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) < today)
    .map((record) => ({ ...record, status: "discarded", reasons: ["Event has ended"] }));
  const reviewRecords = [...parsed.reviewRecords, ...active.filter((record) => record.status !== "valid")];
  const validRecords = active.filter((record) => record.status === "valid");
  const located = await geocodeShootLocations(validRecords);
  validRecords.splice(0, validRecords.length, ...located.ready);
  reviewRecords.push(...located.review, ...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords.splice(0, validRecords.length, ...processed.validRecords);
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let written = 0;
  if (applyRequested && validRecords.length) {
    const { Shoot, Venue } = await connectForApply();
    try {
      for (const { normalizedCandidate, hostName } of validRecords) {
        const comparable = await Shoot.find({ sname: normalizedCandidate.sname, date: normalizedCandidate.date, venueId: normalizedCandidate.venueId, shootId: { $ne: normalizedCandidate.shootId } }).lean();
        const duplicate = comparable.find(existing => sameSite(normalizedCandidate, existing));
        if (duplicate) {
          reviewRecords.push({ status: "needs_review", sourceUrl: SOURCE_URL, sourceId: null, reasons: [`Possible duplicate Shoot ${duplicate.shootId} matches event, date, Venue, and location. Resolve in Venue MVP review before importing.`], normalizedCandidate, existingShootId: duplicate.shootId, hostName, rawLocation: normalizedCandidate.eventLocation || null });
          continue;
        }
        const venue = await Venue.findOne({ venueId: normalizedCandidate.venueId }).lean();
        if (!venue) {
          reviewRecords.push({ status: "needs_review", reasons: ["Canonical host Venue and its own location must be source-confirmed before applying this Shoot"], normalizedCandidate, hostName });
          continue;
        }
        const result = await insertOnly(Shoot, { shootId: normalizedCandidate.shootId }, normalizedCandidate, "Shoot");
        if (result.inserted) written++;
      }
    } finally { await mongoose.disconnect(); }
  }
  const discardedRecords = [...parsed.discardedRecords, ...expired, ...processed.expiredRecords];
  const report = {
    scraperName: "RMAA-Events-V2", sourceUrl: SOURCE_URL, runTimestamp: now.toISOString(), databaseTarget: "ASFinder-Dev", apply: applyRequested,
    counts: { scanned: parsed.candidates.length + parsed.reviewRecords.length + parsed.discardedRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processed.destinationReviewRecords.length, discarded: discardedRecords.length, expired: expired.length + processed.expiredRecords.length, written },
    validRecords: validRecords.map((record) => record.normalizedCandidate), reviewRecords, destinationReviewRecords: processed.destinationReviewRecords, discardedRecords,
  };
  const reports = await writeReports(report);
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply: report.apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  scrapeRmaaEvents().catch((error) => { console.error("RMAA V2 scraper failed: " + error.message); process.exitCode = 1; });
}
