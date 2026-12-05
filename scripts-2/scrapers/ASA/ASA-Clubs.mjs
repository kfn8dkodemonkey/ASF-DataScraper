import "dotenv/config";
import axios from "axios";
import * as cheerio from "cheerio";
import mongoose from "mongoose";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATABASE_TARGETS, SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { insertOnlyCollection, structuralVenueId } from "../../insert-only.mjs";
import { geocodeVenueLocations } from "../../location-utils.mjs";
import { processVenueCollections } from "../../shoot-processing.mjs";
import { ASSOCIATION_RULES_URLS } from "../associations/association-rules-policy.mjs";

const BASE_URL = "https://asaarchery.com";
const CLUBS_URL = `${BASE_URL}/federation-clubs/clubs/`;
const ASSOCIATION_ID = "ASA";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const USER_AGENT = "Mozilla/5.0 (compatible; DataScraper/2.0; +https://asaarchery.com)";

function getVenueId(name, city, state) {
  return structuralVenueId(name, city || "", state || "");
}

function cleanText(value) {
  return String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
}

function parseContact(value) {
  const text = cleanText(value);
  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? null;
  const phoneMatch = text.match(/(?:\+?1[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}/);
  return { phone: phoneMatch?.[0]?.trim() ?? null, email };
}

function cellLines($, cell) {
  const html = $(cell).html() || "";
  const withLineBreaks = html
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(?:p|div|li|address)>/gi, "\n");
  const fragment = cheerio.load(`<div>${withLineBreaks}</div>`);
  return fragment("div").text().split(/\n+/).map(cleanText).filter(Boolean);
}

function parseAddress(value) {
  const lines = (Array.isArray(value) ? value : String(value ?? "").split(/\n+/))
    .map(line => cleanText(line).replace(/\s*,\s*/g, ", "))
    .filter(Boolean);
  const lastLine = lines.at(-1) || "";
  const cityLine = lastLine.match(/^(.+?),\s*([A-Z]{2})(?:\s+(\d{5}(?:-\d{4})?))?$/i);
  if (!cityLine) return null;
  const city = cityLine[1].trim();
  const state = cityLine[2].toUpperCase();
  const zip = cityLine[3] || null;
  const addressLines = lines.slice(0, -1);
  return {
    address: addressLines.join(", ") || null,
    city,
    state,
    zip,
    lat: null,
    lng: null,
  };
}

export function normalizeClubRows(html) {
  const $ = cheerio.load(html);
  const candidates = [];
  const discarded = [];
  $("tr").each((_, row) => {
    const cells = $(row).find("td");
    if (cells.length < 5) return;
    const sourceId = cleanText($(row).attr("id")) || null;
    const status = cleanText($(cells[0]).text());
    if (/expired/i.test(status)) return;
    const nameLines = cellLines($, cells[1]);
    const rawName = nameLines.join(" ");
    const addressLines = cellLines($, cells[3]);
    const rawAddress = addressLines.join(" ");
    const contact = parseContact($(cells[4]).text());
    if (!rawName || !rawAddress) {
      discarded.push({ sourceId, reason: "Missing club name or address", sourceUrl: CLUBS_URL, normalizedCandidate: null });
      return;
    }
    const contactName = cellLines($, cells[2])[0] || "";
    const name = (nameLines[0] || rawName).trim();
    const address = parseAddress(addressLines);
    if (!address) {
      discarded.push({ sourceId, reason: "Could not reliably parse city and state", sourceUrl: CLUBS_URL, normalizedCandidate: { vname: name, rawAddress } });
      return;
    }
    const candidate = {
      venueId: structuralVenueId(name, address.city || "", address.state || ""),
      vname: name,
      accOwner: contactName,
      // Every row comes from the ASA Federation Club directory; retain a more
      // specific Pro Shop classification where the listing name supports it.
      venueType: "Club",
      rangeType: [],
      location: address,
      // The directory does not provide a club-specific website field.
      contact: { ...contact, website: null, socials: [] },
      isClaimed: false,
      sanctioningAssociationIds: [ASSOCIATION_ID],
      source: { name: "ASA Federation Clubs", url: CLUBS_URL, externalId: sourceId },
    };
    const reasons = [];
    if (!candidate.venueId || !candidate.vname || !candidate.location?.city || !candidate.location?.state) reasons.push("Venue name, city, and state are required to derive venueId");
    if (!candidate.venueType) reasons.push("Venue type is not explicit enough to classify");
    const needsReview = reasons.length > 0;
    candidates.push({ ...candidate, _review: needsReview, _reviewReasons: reasons });
  });
  return { candidates, discarded };
}

export function validateCandidate(candidate) {
  const errors = [];
  if (!candidate.venueId) errors.push("venueId is required");
  if (!candidate.vname) errors.push("vname is required");
  if (!candidate.location?.city || !candidate.location?.state) errors.push("Venue city and state are required");
  if (!Array.isArray(candidate.sanctioningAssociationIds) || !candidate.sanctioningAssociationIds.includes(ASSOCIATION_ID)) errors.push("Canonical ASA association reference is required in Venue sanctioningAssociationIds");
  if (candidate.venueType && !["Club", "Range", "Pro Shop", "Association"].includes(candidate.venueType)) errors.push("Unsupported venueType");
  return errors;
}

function csvCell(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return `"${String(text).replace(/"/g, '""')}"`;
}

async function writeReports(document) {
  const records = [
    ...document.validRecords.map((normalizedCandidate) => ({ status: "valid", sourceUrl: CLUBS_URL, sourceId: normalizedCandidate.source?.externalId, reasons: [], normalizedCandidate })),
    ...document.discardedRecords,
    ...document.reviewRecords,
  ];
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, `asa-clubs-review-${stamp}.json`);
  const csvPath = path.join(REPORT_DIR, `asa-clubs-review-${stamp}.csv`);
  await fs.writeFile(jsonPath, `${JSON.stringify(document, null, 2)}\n`);
  const columns = ["scraperName", "sourceUrl", "runTimestamp", "databaseTarget", "applyStatus", "status", "stableId", "sourceExternalId", "sourceUrls", "reasons", "normalizedCandidate"];
  const lines = [columns.map(csvCell).join(","), ...records.map((record) => columns.map((key) => csvCell({
    scraperName: document.scraperName,
    runTimestamp: document.runTimestamp,
    databaseTarget: document.databaseTarget,
    applyStatus: document.apply ? "apply" : "read-only",
    stableId: record.normalizedCandidate?.venueId ?? record.sourceId ?? null,
    sourceExternalId: record.sourceId ?? record.normalizedCandidate?.source?.externalId ?? null,
    sourceUrls: record.normalizedCandidate?.source?.url ? [record.normalizedCandidate.source.url] : [record.sourceUrl].filter(Boolean),
    ...record,
  }[key])).join(","))];
  await fs.writeFile(csvPath, `${lines.join("\r\n")}\r\n`);
  return { jsonPath, csvPath };
}

async function getAssociation() {
  const association = await mongoose.connection.db.collection("associations").findOne({ AssocID: ASSOCIATION_ID });
  return association;
}

async function ensureAssociation() {
  const collection = mongoose.connection.db.collection("associations");
  const association = await collection.findOne({ AssocID: ASSOCIATION_ID });
  if (association) return { association, inserted: false };
  const now = new Date();
  const record = {
    AssocID: ASSOCIATION_ID,
    assocName: "Archery Shooters Association",
    acronym: "ASA",
    membership: BASE_URL,
    websiteUrl: BASE_URL,
    logoUrl: "",
    scope: "National",
    state: null,
    parentID: null,
    inheritsRulesFromParent: false,
    rulesUrl: ASSOCIATION_RULES_URLS.ASA,
    source: { name: "Archery Shooters Association", url: BASE_URL, externalId: ASSOCIATION_ID },
    createdAt: now,
  };
  const result = await collection.updateOne({ AssocID: ASSOCIATION_ID }, { $setOnInsert: record }, { upsert: true });
  return { association: await collection.findOne({ AssocID: ASSOCIATION_ID }), inserted: result.upsertedCount === 1 };
}

async function insertVenue(candidate) {
  const { _review, _reviewReasons, ...venue } = candidate;
  const { isClaimed, ...sourceFields } = venue;
  return insertOnlyCollection(
    mongoose.connection.db.collection("venues"),
    { venueId: sourceFields.venueId },
    { ...sourceFields, isClaimed: false, createdAt: new Date() },
    "Venue"
  );
}

export async function scrapeAsaClubs({ apply = process.argv.includes("--apply") } = {}) {
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) {
    throw new Error(`ASA Clubs scraper is restricted to ${DATABASE_TARGETS.development}; current target is ${SCRAPER_DATABASE_NAME}`);
  }
  const response = await axios.get(CLUBS_URL, { timeout: 20000, headers: { "User-Agent": USER_AGENT } });
  const { candidates, discarded } = normalizeClubRows(response.data);
  const discardedRecords = discarded.map(({ reason, ...item }) => ({ status: "discarded", ...item, reasons: [reason] }));
  const reviewRecords = [];
  let accepted = [];
  for (const candidate of candidates) {
    const errors = validateCandidate(candidate);
    const reviewReasons = [...candidate._reviewReasons, ...errors];
    const { _review, _reviewReasons, ...normalizedCandidate } = candidate;
    if (errors.length || _review) {
      reviewRecords.push({ status: "needs_review", sourceUrl: CLUBS_URL, sourceId: candidate.source.externalId, reasons: reviewReasons, normalizedCandidate });
    } else accepted.push(normalizedCandidate);
  }

  const located = await geocodeVenueLocations(accepted);
  accepted = located.ready;
  reviewRecords.push(...located.review);
  const processed = processVenueCollections(accepted, reviewRecords);
  accepted = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let associationExists = null;
  let written = 0;
  if (apply) {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required for --apply");
    await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
    try {
      const associationResult = await ensureAssociation();
      associationExists = Boolean(associationResult.association);
      for (const venue of accepted) {
        const result = await insertVenue(venue);
        if (result.inserted) written++;
        else if (result.existing) reviewRecords.push({ status: "already_existing", sourceUrl: CLUBS_URL, sourceId: venue.source?.externalId, reasons: ["Existing Venue left unchanged", ...(result.differences || [])], normalizedCandidate: venue });
      }
    } finally {
      await mongoose.disconnect();
    }
  }
  const reportDocument = {
    scraperName: "ASA-Clubs",
    sourceUrl: CLUBS_URL,
    runTimestamp: new Date().toISOString(),
    databaseTarget: DATABASE_TARGETS.development,
    apply,
    associationExists,
    counts: {
      scanned: candidates.length + discarded.length,
      valid: accepted.length,
      discarded: discardedRecords.length,
      needsReview: reviewRecords.length,
      expiredShootsDeleted: 0,
      written,
    },
    validRecords: accepted,
    discardedRecords,
    reviewRecords,
  };
  const reports = await writeReports(reportDocument);
  console.log(JSON.stringify({ target: DATABASE_TARGETS.development, apply, ...reportDocument.counts, reports }, null, 2));
  return { accepted, reviewRecords, reports };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  scrapeAsaClubs().catch((error) => {
    console.error(`ASA Clubs scraper failed: ${error.message}`);
    process.exitCode = 1;
  });
}
