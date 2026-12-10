import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import VenueV2Schema from "../../models/VenueV2Schema.mjs";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import ShootGroupV2Schema from "../../models/ShootGroupV2Schema.mjs";
import { DATABASE_TARGETS, SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { insertOnly, insertOnlyCollection } from "../../insert-only.mjs";
import { geocodeVenueLocations } from "../../location-utils.mjs";
import { processVenueCollections } from "../../shoot-processing.mjs";

export const ASSOCIATION_ID = "NFAA";
export const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
export const makeSlug = (...parts) => parts.map(clean).join("-").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const stableNumber = (value) => Math.abs([...value].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 0));

const STATES = {
  Alabama:"AL", Alaska:"AK", Arizona:"AZ", Arkansas:"AR", California:"CA", Colorado:"CO", Connecticut:"CT", Delaware:"DE", Florida:"FL", Georgia:"GA", Hawaii:"HI", Idaho:"ID", Illinois:"IL", Indiana:"IN", Iowa:"IA", Kansas:"KS", Kentucky:"KY", Louisiana:"LA", Maine:"ME", Maryland:"MD", Massachusetts:"MA", Michigan:"MI", Minnesota:"MN", Mississippi:"MS", Missouri:"MO", Montana:"MT", Nebraska:"NE", Nevada:"NV", "New Hampshire":"NH", "New Jersey":"NJ", "New Mexico":"NM", "New York":"NY", "North Carolina":"NC", "North Dakota":"ND", Ohio:"OH", Oklahoma:"OK", Oregon:"OR", Pennsylvania:"PA", "Rhode Island":"RI", "South Carolina":"SC", "South Dakota":"SD", Tennessee:"TN", Texas:"TX", Utah:"UT", Vermont:"VT", Virginia:"VA", Washington:"WA", "West Virginia":"WV", Wisconsin:"WI", Wyoming:"WY", "District of Columbia":"DC",
};
export function stateCode(value) {
  const text = clean(value);
  if (/^[A-Z]{2}$/i.test(text)) return text.toUpperCase();
  return STATES[text] || null;
}

export function parseDirectoryAddress(value) {
  const parts = clean(value).split(",").map(clean).filter(Boolean);
  if (parts.length < 3) return null;
  const zip = parts.at(-1).match(/\b(\d{5}(?:-\d{4})?)\b/)?.[1] || null;
  const stateRaw = parts.at(-2);
  const state = stateCode(stateRaw);
  const city = parts.at(-3);
  if (!state || !city) return null;
  const addressParts = parts.slice(0, -3);
  return { address: addressParts.join(", ") || null, city, state, zip,  };
}

export function csvCell(value) {
  return `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
}

export async function writeReviewReport(report, baseName) {
  const reportDir = path.resolve(process.cwd(), "scripts-2", "review_log");
  await fs.mkdir(reportDir, { recursive: true });
  const stamp = report.runTimestamp.replace(/[:.]/g, "-");
  const jsonPath = path.join(reportDir, `${baseName}-${stamp}.json`);
  const csvPath = path.join(reportDir, `${baseName}-${stamp}.csv`);
  await fs.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  const rows = [...(report.reviewRecords || []), ...(report.discardedRecords || []), ...(report.programListings || [])];
  const columns = ["status", "sourceUrl", "sourceId", "reasons", "raw", "normalizedCandidate", "groupCandidate"];
  const csv = [columns.map(csvCell).join(","), ...rows.map((row) => columns.map((key) => csvCell(key === "sourceId" ? row.sourceId ?? row.normalizedCandidate?.source?.externalId : row[key])).join(","))];
  await fs.writeFile(csvPath, `${csv.join("\r\n")}\r\n`);
  return { jsonPath, csvPath };
}

export async function writeVenues(venues, apply) {
  const counts = { inserted: 0, updated: 0, skipped: 0, failed: 0 };
  if (!apply || !venues.length) return counts;
  const located = { ready: venues, review: [] };
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) throw new Error(`NFAA writes are restricted to ${DATABASE_TARGETS.development}; configured target is ${SCRAPER_DATABASE_NAME}`);
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  const Venue = mongoose.models.NFAAVenueV2 || mongoose.model("NFAAVenueV2", VenueV2Schema);
  await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
  try {
    const association = await mongoose.connection.db.collection("organizations").findOne({ orgId: ASSOCIATION_ID, organizationType: "Association" });
    if (!association) throw new Error("Association NFAA must already exist by canonical orgId before --apply");
    for (const candidate of located.ready) {
      const { isClaimed, ...fields } = candidate;
      const result = await insertOnly(Venue, { venueId: fields.venueId }, { ...fields, isClaimed: false }, "Venue");
      counts[result.status || (result.inserted ? "inserted" : result.needsReview ? "failed" : "skipped")]++;
    }
    if (located.review.length) await writeReviewReport({ scraperName: "NFAA-Venues", sourceUrl: null, runTimestamp: new Date().toISOString(), databaseTarget: DATABASE_TARGETS.development, apply: true, counts: { valid: located.ready.length, needsReview: located.review.length }, validRecords: located.ready, reviewRecords: located.review, discardedRecords: [] }, "nfaa-venue-geocode-review");
    return counts;
  } finally { await mongoose.disconnect(); }
}

export async function prepareVenues(venues, reviewRecords = []) {
  const located = await geocodeVenueLocations(venues);
  const processed = processVenueCollections(located.ready, [...reviewRecords, ...located.review]);
  return { ready: processed.validRecords, review: processed.reviewRecords };
}

export async function writeShoots(shoots, apply) {
  if (!apply || !shoots.length) return 0;
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) throw new Error(`NFAA writes are restricted to ${DATABASE_TARGETS.development}; configured target is ${SCRAPER_DATABASE_NAME}`);
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  const Shoot = mongoose.models.NFAAShootV2 || mongoose.model("NFAAShootV2", ShootV2Schema);
  await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
  try {
    const association = await mongoose.connection.db.collection("organizations").findOne({ orgId: ASSOCIATION_ID, organizationType: "Association" });
    if (!association) throw new Error("Association NFAA must already exist by canonical orgId before --apply");
    let inserted = 0;
    for (const candidate of shoots) {
      const result = await insertOnly(Shoot, { shootId: candidate.shootId }, candidate, "Shoot");
      if (result.inserted) inserted++;
    }
    return inserted;
  } finally { await mongoose.disconnect(); }
}

export async function writeGroups(groups, apply) {
  if (!apply || !groups.length) return 0;
  if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) throw new Error(`NFAA writes are restricted to ${DATABASE_TARGETS.development}; configured target is ${SCRAPER_DATABASE_NAME}`);
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  const Group = mongoose.models.NFAAShootGroupV2 || mongoose.model("NFAAShootGroupV2", ShootGroupV2Schema);
  await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
  try {
    const association = await mongoose.connection.db.collection("organizations").findOne({ orgId: ASSOCIATION_ID, organizationType: "Association" });
    if (!association) throw new Error("Association NFAA must already exist by canonical orgId before --apply");
    let inserted = 0;
    for (const candidate of groups) {
      const result = await insertOnlyCollection(Group.collection, { groupId: candidate.groupId }, candidate, "ShootGroup");
      if (result.inserted) inserted++;
    }
    return inserted;
  } finally { await mongoose.disconnect(); }
}

export function applyFlag() {
  const unknown = process.argv.slice(2).filter((arg) => arg !== "--apply");
  if (unknown.length) throw new Error("Only --apply is supported");
  return process.argv.includes("--apply");
}
