import axios from "axios";
import * as cheerio from "cheerio";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ASSOCIATION_ID, applyFlag, clean, parseDirectoryAddress, prepareVenues, writeReviewReport, writeVenues } from "./NFAA-utils.mjs";
import { structuralVenueId } from "../../insert-only.mjs";

const SOURCE_URL = "https://nfaausa.com/get-involved/find-a-club";
const SOURCE_NAME = "NFAA Club & Shop Finder";

export function normalizeNfaaClubs(html) {
  const $ = cheerio.load(html);
  const venues = [];
  const discardedRecords = [];
  const reviewRecords = [];
  const seen = new Set();
  $(".oneResult").each((_, element) => {
    const card = $(element);
    const name = clean(card.find("h2.title").first().text()) || clean((card.attr("data-name") || "").replace(/\+/g, " "));
    const rawAddress = clean(card.find("p.grey").first().text());
    const address = parseDirectoryAddress(rawAddress);
    const typeText = clean(card.find(".right > .type").first().text()).toLowerCase();
    const venueType = typeText.includes("club") ? "Club" : typeText.includes("shop") ? "Pro Shop" : null;
    const sourceId = clean(card.attr("data-id") || card.attr("data-venue-id")) || null;
    if (!name || !address) {
      discardedRecords.push({ status: "discarded", sourceUrl: SOURCE_URL, sourceId, raw: { name, rawAddress }, reasons: [!name ? "Venue name is missing" : "Could not parse city, state, and ZIP from Venue address"] });
      return;
    }
    const venueId = structuralVenueId(name, address.city, address.state);
    if (!venueId) {
      reviewRecords.push({ status: "needs_review", sourceUrl: SOURCE_URL, sourceId, reasons: ["Venue name, city, and state are required to derive venueId"], normalizedCandidate: { venueId: null, vname: name, isClaimed: false, accOwner: "", venueType, location: address, source: { name: SOURCE_NAME, url: SOURCE_URL, externalId: sourceId } } });
      return;
    }
    if (seen.has(venueId)) return;
    seen.add(venueId);
    let phone = null; let email = null; let website = null;
    const socials = [];
    card.find("a[href]").each((_, anchor) => {
      const href = String($(anchor).attr("href") || "").trim();
      if (href.startsWith("tel:")) phone = href.slice(4);
      else if (href.startsWith("mailto:")) email = href.slice(7);
      else if (href.includes("facebook.com")) socials.push({ name: "Facebook", url: href });
      else if (/^https?:/i.test(href) && !href.includes("google.com/maps") && !href.includes("nfaausa.com")) website = href;
    });
    const lat = Number.parseFloat(card.attr("data-lat"));
    const lng = Number.parseFloat(card.attr("data-lng"));
    const candidate = {
      venueId, vname: name, isClaimed: false, accOwner: "", venueType,
      location: { ...address, address: (card.attr("data-addr1") || "").trim() || address.address, lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null },
      contact: { phone, email, website, socials }, sanctioningAssociationIds: [ASSOCIATION_ID], rangeType: [],
      source: { name: SOURCE_NAME, url: SOURCE_URL, externalId: sourceId },
    };
    if (!venueType || !venueId) reviewRecords.push({ status: "needs_review", sourceUrl: SOURCE_URL, sourceId, reasons: [...(!venueType ? ["Source does not expose an unambiguous Club or Shop badge"] : []), ...(!venueId ? ["Venue name, city, and state are required to derive venueId"] : [])], normalizedCandidate: candidate });
    else venues.push(candidate);
  });
  return { venues, reviewRecords, discardedRecords };
}

export async function fetchNfaaClubs() {
  const response = await axios.get(SOURCE_URL, { timeout: 30000, headers: { "User-Agent": "Mozilla/5.0 (compatible; DataScraper/2.0)" } });
  return normalizeNfaaClubs(response.data);
}

export async function scrapeNfaaClubs({ apply = applyFlag() } = {}) {
  const { venues: candidates, reviewRecords, discardedRecords } = await fetchNfaaClubs();
  const located = await prepareVenues(candidates, reviewRecords);
  const venues = located.ready;
  reviewRecords.splice(0, reviewRecords.length, ...located.review);
  const writes = await writeVenues(venues, apply);
  const report = { scraperName: "NFAA-ClubsShops-V2", sourceUrl: SOURCE_URL, runTimestamp: new Date().toISOString(), databaseTarget: "ASFinder-Dev", apply, counts: { scanned: venues.length + reviewRecords.length + discardedRecords.length, valid: venues.length, needsReview: reviewRecords.length, discarded: discardedRecords.length, written: writes.inserted + writes.updated, ...writes }, validRecords: venues, reviewRecords, discardedRecords };
  const reports = await writeReviewReport(report, "nfaa-clubs-review");
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) scrapeNfaaClubs().catch((error) => { console.error(`NFAA clubs scraper failed: ${error.message}`); process.exitCode = 1; });
