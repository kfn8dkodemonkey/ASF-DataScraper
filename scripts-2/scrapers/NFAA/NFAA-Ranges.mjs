import axios from "axios";
import * as cheerio from "cheerio";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ASSOCIATION_ID, applyFlag, clean, parseDirectoryAddress, prepareVenues, writeReviewReport, writeVenues } from "./NFAA-utils.mjs";
import { structuralVenueId } from "../../insert-only.mjs";

const SOURCE_URL = "https://nfaausa.com/get-involved/find-a-range";
const SOURCE_NAME = "NFAA Range Finder";

function normalizeRangeType(raw) {
  const value = clean(raw).toLowerCase();
  if (value.includes("indoor")) return "Indoor";
  if (value.includes("outdoor target")) return "Outdoor Target";
  if (value.includes("outdoor field")) return "Outdoor Field";
  if (/\b3\s*-?\s*d\b/.test(value)) return "3D";
  if (value.includes("field")) return "Outdoor Field";
  if (value.includes("target")) return "Outdoor Target";
  return null;
}

export function normalizeNfaaRanges(html) {
  const $ = cheerio.load(html);
  const byId = new Map();
  const discardedRecords = [];
  const reviewRecords = [];
  $(".oneResult").each((_, element) => {
    const card = $(element);
    const name = clean(card.find("h2.title").first().text()) || clean((card.attr("data-name") || "").replace(/\+/g, " "));
    const rawAddress = clean(card.find("p.grey").first().text());
    const address = parseDirectoryAddress(rawAddress);
    const rawType = clean(card.find(".right .type").first().text());
    const rangeType = normalizeRangeType(rawType);
    const sourceId = clean(card.attr("data-id") || card.attr("data-venue-id")) || null;
    if (!name || !address) {
      discardedRecords.push({ status: "discarded", sourceUrl: SOURCE_URL, sourceId, raw: { name, rawAddress, rawType }, reasons: [!name ? "Venue name is missing" : "Could not parse city, state, and ZIP from Venue address"] });
      return;
    }
    if (!rangeType) {
      reviewRecords.push({ status: "needs_review", sourceUrl: SOURCE_URL, sourceId, raw: { name, rawAddress, rawType }, reasons: ["Range type could not be classified from the source badge"] });
      return;
    }
    const venueId = structuralVenueId(name, address.city, address.state);
    if (!venueId) {
      reviewRecords.push({ status: "needs_review", sourceUrl: SOURCE_URL, sourceId, raw: { name, rawAddress, rawType }, reasons: ["Venue name, city, and state are required to derive venueId"], normalizedCandidate: { venueId: null, vname: name, isClaimed: false, accOwner: "", venueType: "Range", location: address, rangeType: [rangeType], source: { name: SOURCE_NAME, url: SOURCE_URL, externalId: sourceId } } });
      return;
    }
    const existing = byId.get(venueId);
    if (existing) {
      // Repeated source IDs are duplicate directory cards for the same stable Venue.
      // Keep one candidate while preserving both source references.
      if (!existing.rangeType.includes(rangeType)) existing.rangeType.push(rangeType);
      existing.source.relatedExternalIds ??= [];
      if (sourceId && !existing.source.relatedExternalIds.includes(sourceId)) existing.source.relatedExternalIds.push(sourceId);
      return;
    }
    const lat = Number.parseFloat(card.attr("data-lat"));
    const lng = Number.parseFloat(card.attr("data-lng"));
    const venue = {
      venueId, vname: name, isClaimed: false, accOwner: "", venueType: "Range",
      location: { ...address, address: (card.attr("data-addr1") || "").trim() || address.address, lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null },
      contact: { phone: null, email: null, website: null, socials: [] }, sanctioningAssociationIds: [ASSOCIATION_ID], rangeType: [rangeType],
      source: { name: SOURCE_NAME, url: SOURCE_URL, externalId: sourceId },
    };
    byId.set(venueId, venue);
  });
  return { venues: [...byId.values()], reviewRecords, discardedRecords };
}

export async function fetchNfaaRanges() {
  const response = await axios.get(SOURCE_URL, { timeout: 30000, headers: { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" } });
  return normalizeNfaaRanges(response.data);
}

export async function scrapeNfaaRanges({ apply = applyFlag() } = {}) {
  const { venues: candidates, reviewRecords, discardedRecords } = await fetchNfaaRanges();
  const located = await prepareVenues(candidates, reviewRecords);
  const venues = located.ready;
  reviewRecords.splice(0, reviewRecords.length, ...located.review);
  const writes = await writeVenues(venues, apply);
  const report = { scraperName: "NFAA-Ranges-V2", sourceUrl: SOURCE_URL, runTimestamp: new Date().toISOString(), databaseTarget: "ASFinder-Dev", apply, counts: { scanned: venues.length + reviewRecords.length + discardedRecords.length, valid: venues.length, needsReview: reviewRecords.length, discarded: discardedRecords.length, written: writes.inserted + writes.updated, ...writes }, validRecords: venues, reviewRecords, discardedRecords };
  const reports = await writeReviewReport(report, "nfaa-ranges-review");
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) scrapeNfaaRanges().catch((error) => { console.error(`NFAA ranges scraper failed: ${error.message}`); process.exitCode = 1; });
