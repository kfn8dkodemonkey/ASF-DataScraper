import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { insertOnly } from "../../insert-only.mjs";
import { localDateOnly } from "../../shoot-expiration.mjs";
import { fileURLToPath } from "node:url";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import VenueV2Schema from "../../models/VenueV2Schema.mjs";
import AssociationV2Schema from "../../models/AssociationV2Schema.mjs";
import { SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { geocodeShootLocations } from "../../location-utils.mjs";
import { moveInvalidCandidatesToReview } from "../../candidate-validator.mjs";
import { processShootCandidate, processShootCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://www.washingtonstatearchery.com/?EventListViewMode=1&EventViewMode=1";
const CALENDAR_URL = "https://www.washingtonstatearchery.com/WSAA-Event-Calendar";
const SOURCE_NAME = "Washington State Archery Association Events";
const SOURCE_HOST = "www.washingtonstatearchery.com";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();

const eventDetailUrl = (href) => {
  try {
    const url = new URL(href, `https://${SOURCE_HOST}`);
    if (url.hostname !== SOURCE_HOST) return null;
    const match = url.pathname.match(/^\/event-(\d+)\/?$/i);
    return match ? { id: match[1], url: `https://${SOURCE_HOST}/event-${match[1]}` } : null;
  } catch { return null; }
};

function extractEventLinks(html) {
  const $ = cheerio.load(html);
  const links = new Map();
  $("a[href]").each((_, element) => {
    const link = eventDetailUrl($(element).attr("href"));
    if (link && !links.has(link.id)) links.set(link.id, { ...link, label: clean($(element).text()) || null });
  });
  return [...links.values()];
}

function usDate(value) {
  const match = clean(value).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!match) return null;
  const [, month, day, year] = match;
  const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date ? null : date;
}

function addressFromText(value) {
  const text = clean(value);
  const match = text.match(/\b(\d{1,6}\s+[\w.#'/-]+(?:\s+[\w.#'/-]+){0,7}),\s*([A-Z][A-Za-z .'-]+?),?\s+([A-Z]{2})\s+(\d{5})(?:-\d{4})?\b/);
  if (!match) return null;
  return { address: clean(match[1]), city: clean(match[2]), state: match[3], zip: match[4] };
}

function parseLocationParts(locationText, parsedAddress, detailText) {
  const sourceLocation = clean(locationText);
  const address = parsedAddress || addressFromText(detailText) || addressFromText(sourceLocation);
  if (address) {
    const namePart = sourceLocation.split(/,\s*(?=\d)/)[0];
    return { name: /^\d/.test(namePart) ? null : namePart || null, ...address };
  }
  const stateAtEnd = sourceLocation.match(/^(.+?),\s*([^,]+?),?\s+([A-Z]{2})$/)
    || sourceLocation.match(/^(.+?),\s*([^,]+?),\s*([A-Z]{2})$/);
  if (stateAtEnd) return { name: clean(stateAtEnd[1]), address: null, city: clean(stateAtEnd[2]), state: stateAtEnd[3], zip: null };
  return { name: sourceLocation || null, address: null, city: null, state: null, zip: null };
}

export function parseWsaaEventDetail(html, url) {
  const $ = cheerio.load(html);
  const id = eventDetailUrl(url)?.id || null;
  const title = $("h1, h2").toArray().map((element) => clean($(element).text()))
    .find((text) => text && !/^washington state archery association$/i.test(text) && !/^back$/i.test(text)) || null;
  const body = clean($("body").text());
  const description = $(".boxBodyContentOuterContainer").first();
  const detailText = clean(description.text());
  const startText = body.match(/\bStart\s+(\d{1,2}\/\d{1,2}\/\d{4})/i)?.[1] || null;
  const endText = body.match(/\bEnd\s+(\d{1,2}\/\d{1,2}\/\d{4})/i)?.[1] || startText;
  const locationElement = $("#FunctionalBlock1_ctl00_eventPageViewBase_ctl00_ctl00_eventInfoBox_locationLi").text();
  const rawLocation = locationElement || html.match(/\blocation:\s*'([^']*)'/i)?.[1] || "";
  const locationText = clean(rawLocation).replace(/^Location\s*/i, "") || null;
  const address = description.find("p, li").toArray()
    .map((element) => addressFromText($(element).text()))
    .find(Boolean) || null;
  const physicalLocation = parseLocationParts(locationText, address, detailText);
  const childEventLinks = extractEventLinks($(".boxBodyContentOuterContainer").html() || "");
  const officialChampionship = /\bWSAA\b/i.test(`${title || ""} ${detailText}`)
    && /\bchampionship\b/i.test(`${title || ""} ${detailText}`);
  const explicitHost = detailText.match(/\b(?:hosted by|host organization|organizer)\s*:?\s*([^.;\n]{2,100})/i)?.[1] || null;

  return {
    id, title, date: usDate(startText), endDate: usDate(endText),
    locationName: physicalLocation.name,
    address: address || (physicalLocation.address || physicalLocation.city ? physicalLocation : null),
    physicalLocation,
    detailText,
    childEventLinks,
    officialChampionship,
    organizerAssociationName: officialChampionship ? "Washington State Archery Association" : null,
    hostName: clean(explicitHost) || null,
  };
}

function nonShootReason(detail) {
  const title = detail.title || "";
  if (/^WSAA Calendar\s+\d{4}$/i.test(title)) return "Calendar submission or planning form, not a Shoot occurrence";
  if (/\bconvention\b|\bmember appreciation picnic\b/i.test(title)) return "Association administrative or social event, not a Shoot";
  if (/\bindoor league\b/i.test(title) && /local range|local club/i.test(detail.detailText)) return "Distributed league program; local range occurrences are not identified by this program page";
  return null;
}

function candidateFromDetail(detail, url, now) {
  const reasons = [];
  const location = detail.physicalLocation || (detail.address ? { name: detail.locationName, ...detail.address } : null);
  const hasOrganizerAssociation = Boolean(detail.organizerAssociationName);
  const eventLocation = location?.city && location?.state ? {
    name: location.name || null, address: location.address || null,
    city: location.city, state: location.state, zip: location.zip || null,
    lat: null, lng: null,
  } : null;
  const candidate = {
    isVerified: false,
    shootId: null,
    sname: detail.title,
    venueId: null,
    // A named WSAA championship is association-organized based on its event
    // detail and WSAA's official championship program. The catalog lookup is
    // performed separately; no non-catalog Association ID is invented here.
    associationId: undefined,
    date: detail.date,
    endDate: detail.endDate,
    isDestination: false,
    eventLocation,
    group: null,
    sanctioningAssociationIds: [],
    source: { name: SOURCE_NAME, url, externalId: detail.id, relatedUrls: [CALENDAR_URL], lastSeenAt: now },
  };
  const classificationEvidence = detail.officialChampionship ? { officialStateAssociation: true } : {};
  const processed = processShootCandidate(candidate, { classificationEvidence });
  if (detail.organizerAssociationName) reasons.push("Organizer is the Washington State Archery Association, but no matching canonical Association record exists");
  else if (detail.hostName) reasons.push(`Source names host ${detail.hostName}, but its organizer relationship is not established in the canonical Venue catalog`);
  else reasons.push("Source does not explicitly identify a canonical organizing Venue or Association");
  if (!detail.date) reasons.push("Missing or invalid event start date");
  if (!eventLocation) reasons.push("Physical event address, city, state, and coordinates are incomplete");
  else reasons.push("Physical event coordinates require geocoding");
  reasons.push(...processed.reasons);
  return {
    status: "needs_review", reasons: [...new Set(reasons)],
    organizerEvidence: detail.organizerAssociationName || detail.hostName || null,
    raw: { locationName: detail.locationName, address: detail.address, physicalLocation: detail.physicalLocation, detailText: detail.detailText },
    normalizedCandidate: processed.candidate,
  };
}

/** Normalize official Washington WSAA event pages; the calendar-listing page is only a link index. */
export function normalizeWsaaEventPages(pages, { now = new Date() } = {}) {
  const candidates = [], reviewRecords = [], discardedRecords = [], seen = new Set();
  const parentIdsWithChildren = new Set(pages.filter((page) => page.detail?.childEventLinks?.length).map((page) => page.detail.id));
  for (const page of pages) {
    const detail = page.detail || parseWsaaEventDetail(page.html, page.url);
    if (!detail.id || seen.has(detail.id)) continue;
    seen.add(detail.id);
    const url = page.url || `https://${SOURCE_HOST}/event-${detail.id}`;
    if (parentIdsWithChildren.has(detail.id)) {
      discardedRecords.push({ status: "discarded", sourceUrl: url, sourceId: detail.id, reasons: ["Parent event links to separate location-specific registrations; child event pages represent the occurrences"], raw: { title: detail.title, date: detail.date, endDate: detail.endDate, locationName: detail.locationName, detailText: detail.detailText, childEventIds: detail.childEventLinks.map((link) => link.id) } });
      continue;
    }
    const administrativeReason = nonShootReason(detail);
    if (administrativeReason) {
      discardedRecords.push({ status: "discarded", sourceUrl: url, sourceId: detail.id, reasons: [administrativeReason], raw: { title: detail.title, date: detail.date, locationName: detail.locationName } });
      continue;
    }
    if (!detail.title) {
      const accessRestricted = detail.fetchError === "Linked event detail requires authorization";
      discardedRecords.push({ status: "discarded", sourceUrl: url, sourceId: detail.id, reasons: [detail.fetchError || "Event detail page has no title"], raw: { linkLabel: page.linkLabel || null, parentEventId: page.discoveredFrom || null, fetchStatus: accessRestricted ? "authorization-required" : "unavailable" } });
      continue;
    }
    const record = candidateFromDetail(detail, url, now);
    if (!detail.date) {
      reviewRecords.push(record);
      continue;
    }
    if ((detail.endDate || detail.date) < localDateOnly(now)) {
      discardedRecords.push({ ...record, status: "discarded", reasons: ["Event has ended"], sourceUrl: url, sourceId: detail.id });
      continue;
    }
    reviewRecords.push(record);
  }
  return { candidates, reviewRecords, discardedRecords, shootPagesScanned: seen.size };
}

export async function fetchWsaaSchedule({ get = axios.get } = {}) {
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; WSAA-V2-Scraper/2.0)" };
  const listing = await get(SOURCE_URL, { headers, timeout: 30000 });
  const queue = extractEventLinks(String(listing.data));
  const pages = [], visited = new Set();
  while (queue.length && visited.size < 60) {
    const item = queue.shift();
    if (visited.has(item.id)) continue;
    visited.add(item.id);
    try {
      const response = await get(item.url, { headers, timeout: 20000 });
      const html = String(response.data);
      const detail = parseWsaaEventDetail(html, item.url);
      const finalUrl = response.request?.res?.responseUrl || response.request?.responseURL || item.url;
      if (/\/Sys\/Login(?:\?|$)/i.test(finalUrl) || /authorization required/i.test(html)) {
        detail.fetchError = "Linked event detail requires authorization";
      }
      pages.push({ url: item.url, html, detail, linkLabel: item.label || null, discoveredFrom: item.parentId || null });
      for (const child of detail.childEventLinks) {
        if (!visited.has(child.id) && !queue.some((queued) => queued.id === child.id)) queue.push({ ...child, parentId: item.id });
      }
    } catch (error) {
      pages.push({ url: item.url, detail: { id: item.id, title: null, date: null, endDate: null, locationName: null, address: null, detailText: "", childEventLinks: [], fetchError: error.message }, linkLabel: item.label || null, discoveredFrom: item.parentId || null });
    }
  }
  return { pages, eventLinksFound: visited.size };
}

async function writeReports(report) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = report.runTimestamp.replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, `wsaa-events-review-${stamp}.json`);
  const csvPath = path.join(REPORT_DIR, `wsaa-events-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
  const rows = [...report.reviewRecords, ...report.discardedRecords];
  const headers = ["status", "sourceUrl", "sourceId", "organizerEvidence", "reasons", "raw", "normalizedCandidate"];
  const quote = (value) => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  const csvRows = rows.map((row) => headers.map((key) => quote(key === "sourceUrl" ? row.normalizedCandidate?.source?.url || row.sourceUrl : key === "sourceId" ? row.normalizedCandidate?.source?.externalId || row.sourceId : row[key])).join(","));
  await fs.writeFile(csvPath, [headers.map(quote).join(","), ...csvRows].join("\r\n") + "\r\n");
  return { jsonPath, csvPath };
}

async function connectForApply() {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") throw new Error(`WSAA writes are restricted to ASFinder-Dev; configured target is ${SCRAPER_DATABASE_NAME}`);
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
  return {
    Shoot: mongoose.models.WSAAShootV2 || mongoose.model("WSAAShootV2", ShootV2Schema),
    Venue: mongoose.models.WSAAVenueV2 || mongoose.model("WSAAVenueV2", VenueV2Schema),
    Association: mongoose.models.WSAAAssociationV2 || mongoose.model("WSAAAssociationV2", AssociationV2Schema),
  };
}

export async function scrapeWsaaEvents({ applyRequested = process.argv.includes("--apply"), now = new Date() } = {}) {
  const fetched = await fetchWsaaSchedule();
  const parsed = normalizeWsaaEventPages(fetched.pages, { now });
  const reviewRecords = [...parsed.reviewRecords];
  let validRecords = [];
  const located = await geocodeShootLocations(validRecords);
  validRecords = located.ready;
  reviewRecords.push(...located.review);
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let written = 0;
  if (applyRequested && validRecords.length) {
    const { Shoot, Venue, Association } = await connectForApply();
    try {
      for (const { normalizedCandidate } of validRecords) {
        const venue = normalizedCandidate.venueId ? await Venue.findOne({ venueId: normalizedCandidate.venueId }).lean() : null;
        const association = normalizedCandidate.associationId ? await Association.findOne({ AssocID: normalizedCandidate.associationId }).lean() : null;
        if ((normalizedCandidate.venueId && !venue) || (normalizedCandidate.associationId && !association)) continue;
        const result = await insertOnly(Shoot, { shootId: normalizedCandidate.shootId }, normalizedCandidate, "Shoot");
        if (result.inserted) written++;
      }
    } finally { await mongoose.disconnect(); }
  }
  const report = {
    scraperName: "WSAA-Events-V2", sourceUrl: SOURCE_URL, runTimestamp: now.toISOString(), databaseTarget: "ASFinder-Dev", apply: applyRequested,
    counts: {
      eventLinksFound: fetched.eventLinksFound,
      scanned: parsed.shootPagesScanned,
      valid: validRecords.length,
      needsReview: reviewRecords.length,
      destinationReview: processed.destinationReviewRecords.length,
      discarded: parsed.discardedRecords.length + processed.expiredRecords.length,
      expired: processed.expiredRecords.length,
      detailPagesRestricted: parsed.discardedRecords.filter((record) => record.raw?.fetchStatus === "authorization-required").length,
      written,
    },
    validRecords: validRecords.map((record) => record.normalizedCandidate),
    reviewRecords,
    destinationReviewRecords: processed.destinationReviewRecords,
    discardedRecords: [...parsed.discardedRecords, ...processed.expiredRecords],
  };
  const reports = await writeReports(report);
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply: report.apply }, null, 2));
  return report;
}

export { extractEventLinks, nonShootReason, normalizeWsaaEventPages as normalizeWsaaSchedule };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  scrapeWsaaEvents().catch((error) => { console.error("WSAA V2 scraper failed: " + error.message); process.exitCode = 1; });
}
