import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import fs from "node:fs/promises";
import path from "node:path";
import { structuralShootId, structuralVenueId, assignMultiLocationIds } from "../../insert-only.mjs";
import { fileURLToPath } from "node:url";
import { moveInvalidCandidatesToReview } from "../../candidate-validator.mjs";
import { processShootCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://asaarchery.com/federation-clubs/qualifier-champ-dates/";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
const isoDate = (value) => {
  const match = clean(value).match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!match) return null;
  const year = match[3].length === 2 ? `20${match[3]}` : match[3];
  return `${year}-${String(Number(match[1])).padStart(2, "0")}-${String(Number(match[2])).padStart(2, "0")}`;
};

export function normalizeAsaLocalEvents(html) {
  const $ = cheerio.load(html);
  const candidates = [];
  const discardedRecords = [];
  $("tr").each((_, row) => {
    const cells = $(row).find("td");
    if (cells.length < 8) return;
    const stateText = clean($(cells[0]).text()).split("/")[0];
    const state = /^[A-Z]{2}$/i.test(stateText) ? stateText.toUpperCase() : null;
    const sourceTitle = clean($(cells[1]).text());
    const contactName = clean($(cells[2]).text());
    const city = null; // The qualifier date table has no event-city field.
    const startDate = isoDate($(cells[5]).text());
    const endDate = isoDate($(cells[6]).text()) || startDate;
    if (!sourceTitle) {
      discardedRecords.push({ status: "discarded", sourceUrl: SOURCE_URL, sourceId: null, reasons: ["Missing event title"], raw: $(row).text() });
      return;
    }
    if (!startDate) {
      candidates.push({ status: "needs_review", reasons: ["Missing or invalid event date"], normalizedCandidate: { isVerified: false, shootId: structuralShootId(`${sourceTitle || "Event"} State Qualifier`, "", state || "", "", sourceTitle), sname: `${sourceTitle} State Qualifier`, venueId: structuralVenueId(sourceTitle, "", state || ""), date: null, endDate: null, isDestination: false, eventLocation: null, group: null, sanctioningAssociationIds: ["ASA"], source: { name: "ASA Qualifier / Champ Dates", url: SOURCE_URL, externalId: null, relatedUrls: [], lastSeenAt: new Date() } } });
      return;
    }
    const title = sourceTitle.replace(/^\b\d+[A-Z]+\b\s*/i, "").trim();
    const venueId = null; // Event title and contact name do not establish a canonical Venue.
    const normalizedCandidate = {
      isVerified: false, shootId: null, sname: `${title} State Qualifier`,
      venueId,
      date: startDate, endDate,
      isDestination: false,
      eventLocation: city && state ? { name: null, address: null, city, state, zip: null, lat: null, lng: null } : null,
      group: null, sanctioningAssociationIds: ["ASA"],
      source: { name: "ASA Qualifier / Champ Dates", url: SOURCE_URL, externalId: null, relatedUrls: [], lastSeenAt: new Date() },
    };
    const reasons = [];
    if (!venueId) reasons.push("ASA qualifier calendar does not identify a canonical organizing Venue");
    if (!startDate || !venueId) reasons.push("Event name, date, and venueId are required to derive shootId");
    if (!city || !state) reasons.push("ASA qualifier calendar does not provide both event city and state");
    candidates.push({ status: reasons.length ? "needs_review" : "valid", reasons, normalizedCandidate });
  });
  return { candidates, discardedRecords };
}

async function writeReports(document) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, `asa-local-review-${stamp}.json`);
  const csvPath = path.join(REPORT_DIR, `asa-local-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, `${JSON.stringify(document, null, 2)}\n`);
  const rows = [...document.validRecords.map((normalizedCandidate) => ({ status: "valid", reasons: [], normalizedCandidate })), ...document.reviewRecords, ...document.discardedRecords];
  const headers = ["status", "sourceUrl", "sourceId", "reasons", "normalizedCandidate"];
  const quote = (value) => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  const csv = [headers.map(quote).join(","), ...rows.map((row) => headers.map((key) => quote(row[key] ?? row.normalizedCandidate?.source?.[key === "sourceId" ? "externalId" : "url"])).join(","))].join("\r\n");
  await fs.writeFile(csvPath, `${csv}\r\n`);
  return { jsonPath, csvPath };
}

export async function scrapeAsaLocal() {
  const applyRequested = process.argv.includes("--apply");
  const response = await axios.get(SOURCE_URL, { timeout: 20000, headers: { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" } });
  const { candidates, discardedRecords } = normalizeAsaLocalEvents(response.data);
  let validRecords = candidates.filter((item) => item.status === "valid").map((item) => ({ ...item, normalizedCandidate: item.normalizedCandidate }));
  const reviewRecords = candidates.filter((item) => item.status !== "valid");
  reviewRecords.push(...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  const sourceNotice = clean(cheerio.load(response.data)("body").text()).match(/\d{4} Dates will be posted[^.]*\.?/i)?.[0] ?? null;
  const applyReason = applyRequested ? "No candidates were eligible for direct apply; the source rows do not identify a canonical organizing Venue or physical event location. Candidates are in the review log for source-backed correction before import." : null;
  discardedRecords.push(...processed.expiredRecords);
  const report = { scraperName: "ASA-Local", sourceUrl: SOURCE_URL, runTimestamp: new Date().toISOString(), databaseTarget: "ASFinder-Dev", apply: false, applyRequested, applyReason, sourceNotice, counts: { scanned: candidates.length + discardedRecords.length - processed.expiredRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processed.destinationReviewRecords.length, discarded: discardedRecords.length, expired: processed.expiredRecords.length, written: 0 }, validRecords: validRecords.map(record => record.normalizedCandidate), reviewRecords, destinationReviewRecords: processed.destinationReviewRecords, discardedRecords };
  const reports = await writeReports(report);
  console.log(JSON.stringify({ ...report.counts, reports }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) scrapeAsaLocal().catch((error) => { console.error(`ASA local preview failed: ${error.message}`); process.exitCode = 1; });
