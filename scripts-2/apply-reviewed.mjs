import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import ShootV2Schema from "./models/ShootV2Schema.mjs";
import VenueV2Schema from "./models/VenueV2Schema.mjs";
import { insertOnly, resolveOrganizationOwner } from "./insert-only.mjs";
import { isValidShootId } from "./shoot-id.mjs";
import { applyEventClassification, validateV2Candidate } from "./candidate-validator.mjs";
import { DATABASE_TARGETS, SCRAPER_DATABASE_NAME } from "./database-config.mjs";

// Reviewed file shape: { records: [{ status: "approved", normalizedCandidate: {...} }] }
const inputPath = process.argv[2];
const apply = process.argv.includes("--apply");
if (!inputPath) throw new Error("Usage: node scripts-2/apply-reviewed.mjs <review.json> [--apply]");
if (SCRAPER_DATABASE_NAME !== DATABASE_TARGETS.development) throw new Error(`Reviewed imports are restricted to ${DATABASE_TARGETS.development}`);

const document = JSON.parse(await fs.readFile(path.resolve(inputPath), "utf8"));
const records = (document.records || document.reviewRecords || []).filter(record => record.status === "approved" && record.normalizedCandidate);
const isIsoDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
const unusablePlace = value => typeof value !== "string" || !value.trim() || /^(tbd|unknown|n\/a)$/i.test(value.trim());

async function schemaErrors(Schema, candidate) {
  try { await new (mongoose.Model ?? mongoose.model)("", Schema)(candidate).validate(); return []; }
  catch (error) { return Object.values(error.errors || {}).map(item => item.message).concat(error.errors ? [] : [error.message]); }
}

const rejected = [];
for (const record of records) {
  const candidate = record.normalizedCandidate;
  const reasons = [];
  if (candidate.venue) {
    const venue = candidate.venue;
    if (venue.isVerified !== undefined) reasons.push("Venue objects must not include isVerified");
    if (venue.isClaimed !== false) reasons.push("New scraper Venues must set isClaimed:false");
    if (!venue.location || unusablePlace(venue.location.city) || unusablePlace(venue.location.state)) reasons.push("Venue requires source-confirmed city and state");
    else if (!Number.isFinite(venue.location.lat) || !Number.isFinite(venue.location.lng)) reasons.push("Known Venue city and state require numeric geocoded coordinates");
    reasons.push(...(await schemaErrors(VenueV2Schema, venue)).map(reason => `Invalid Venue: ${reason}`));
  }
  const hasVenueOrganizer = typeof candidate.venueId === "string" && Boolean(candidate.venueId.trim());
  const hasOrganizationOrganizer = typeof candidate.orgId === "string" && Boolean(candidate.orgId.trim());
  if (hasVenueOrganizer === hasOrganizationOrganizer) reasons.push("Exactly one organizing Venue venueId or Organization orgId is required");
  if (!candidate.sname || !isIsoDate(candidate.date) || hasVenueOrganizer === hasOrganizationOrganizer) reasons.push("Event name, valid date, and exactly one organizer reference are required to derive shootId");
  else if (!isValidShootId(candidate.shootId, candidate)) reasons.push("shootId must use event name, date, and typed organizer identity");
  if (!isIsoDate(candidate.date) || (candidate.endDate != null && (!isIsoDate(candidate.endDate) || candidate.endDate < candidate.date))) reasons.push("Valid ISO event dates are required");
  applyEventClassification(candidate);
  reasons.push(...validateV2Candidate(candidate, "Shoot"));
  if (candidate.isVerified !== false) reasons.push("New scraper Shoots must start with isVerified:false");
  if (candidate.isLeague != null && typeof candidate.isLeague !== "boolean") reasons.push("isLeague must be a Boolean when supplied");
  candidate.isLeague ??= false;
  if (candidate.eventLocation != null && (unusablePlace(candidate.eventLocation.city) || unusablePlace(candidate.eventLocation.state) || !Number.isFinite(candidate.eventLocation.lat) || !Number.isFinite(candidate.eventLocation.lng))) reasons.push("Known event locations require confirmed city, state, and numeric coordinates");
  if (candidate.eventLocation !== undefined && candidate.eventLocation !== null && (Array.isArray(candidate.eventLocation) || typeof candidate.eventLocation !== "object")) reasons.push("eventLocation must be a flat object or null");
  const schemaCandidate = { ...candidate };
  delete schemaCandidate.classificationEvidence;
  delete schemaCandidate.classificationReviewFlags;
  reasons.push(...(await schemaErrors(ShootV2Schema, schemaCandidate)).map(reason => `Invalid Shoot: ${reason}`));
  if (reasons.length) rejected.push({ ...record, status: "needs_review", reasons: [...(record.reasons || []), ...reasons] });
}
const eligible = records.filter(record => !rejected.includes(record));
const validStandaloneVenues = records.filter(record => record.normalizedCandidate.venue && !rejected.some(item => item === record && item.reasons?.some(reason => reason.startsWith("Invalid Venue:") || reason.includes("Venue objects") || reason.startsWith("Venue requires") || reason.startsWith("Known Venue"))));
let inserted = 0, existing = 0;
let venuesInserted = 0, venuesUpdated = 0, venuesSkipped = 0, venuesFailed = 0;
if (apply && (eligible.length || validStandaloneVenues.length)) {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: DATABASE_TARGETS.development });
  try {
    const Shoot = mongoose.models.ReviewedShootV2 || mongoose.model("ReviewedShootV2", ShootV2Schema);
    const Venue = mongoose.models.ReviewedVenueV2 || mongoose.model("ReviewedVenueV2", VenueV2Schema);
    const organizations = mongoose.connection.db.collection("organizations");
    const groups = mongoose.connection.db.collection("shootGroups");
    const writtenVenues = new Set();
    for (const { normalizedCandidate: candidate } of validStandaloneVenues) {
      const embedded = candidate.venue;
      if (writtenVenues.has(embedded.venueId)) continue;
      const result = await insertOnly(Venue, { venueId: embedded.venueId }, embedded, "Venue");
      writtenVenues.add(embedded.venueId);
      if (result.inserted) venuesInserted++;
      else if (result.updated) venuesUpdated++;
      else if (result.needsReview || result.failed) venuesFailed++;
      else venuesSkipped++;
    }
    for (const { normalizedCandidate: candidate } of eligible) {
      if (candidate.venueId) {
        const venue = await Venue.findOne({ venueId: candidate.venueId }).lean();
        if (!venue && candidate.venue?.venueId !== candidate.venueId) { rejected.push({ status: "needs_review", normalizedCandidate: candidate, reasons: [`Venue ${candidate.venueId} must exist before importing this Shoot`] }); continue; }
      } else {
        const organizer = await resolveOrganizationOwner(mongoose.connection.db, candidate.orgId);
        if (organizer.status !== "resolved") { rejected.push({ status: "needs_review", normalizedCandidate: candidate, reasons: [`Organization ${candidate.orgId} must resolve to exactly one existing Venue or Organization before importing this Shoot`] }); continue; }
      }
      if (candidate.group?.groupId) {
        const group = await groups.findOne({ groupId: candidate.group.groupId });
        if (!group) { rejected.push({ status: "needs_review", normalizedCandidate: candidate, reasons: [`Shoot group ${candidate.group.groupId} must exist before importing this Shoot`] }); continue; }
        if (group.groupName !== candidate.group.groupName || group.groupType !== candidate.group.groupType || (group.ownerID ?? null) !== (candidate.group.ownerID ?? null)) {
          rejected.push({ status: "needs_review", normalizedCandidate: candidate, reasons: [`Shoot group metadata does not match catalog record ${candidate.group.groupId}`] }); continue;
        }
      }
      const ids = [...(candidate.sanctioningAssociationIds || [])];
      const found = ids.length ? await organizations.find({ orgId: { $in: ids }, organizationType: "Association" }, { projection: { orgId: 1 } }).toArray() : [];
      const present = new Set(found.map(item => item.orgId));
      const missing = ids.filter(id => !present.has(id));
      if (missing.length) { rejected.push({ status: "needs_review", normalizedCandidate: candidate, reasons: [`Missing canonical Association Organizations: ${missing.join(", ")}`] }); continue; }
      const result = await insertOnly(Shoot, { shootId: candidate.shootId }, candidate, "Shoot");
      if (result.inserted) inserted++; else existing++;
    }
  } finally { await mongoose.disconnect(); }
}
const output = { runTimestamp: new Date().toISOString(), databaseTarget: DATABASE_TARGETS.development, apply, counts: { approved: records.length, eligible: eligible.length, inserted, existing, venuesInserted, venuesUpdated, venuesSkipped, venuesFailed, needsReview: rejected.length }, reviewRecords: rejected };
const outJson = path.resolve("scripts-2", "review_log", `reviewed-import-${Date.now()}.json`);
const outCsv = outJson.replace(/\.json$/, ".csv");
await fs.mkdir(path.dirname(outJson), { recursive: true });
await fs.writeFile(outJson, `${JSON.stringify(output, null, 2)}\n`);
const quote = value => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
const columns = ["status", "sourceUrl", "sourceId", "reasons", "normalizedCandidate"];
const rows = rejected.map(record => columns.map(key => quote(key === "sourceUrl" ? record.sourceUrl ?? record.normalizedCandidate?.source?.url : key === "sourceId" ? record.sourceId ?? record.normalizedCandidate?.source?.externalId : record[key])).join(","));
await fs.writeFile(outCsv, `${[columns.map(quote).join(","), ...rows].join("\r\n")}\r\n`);
console.log(JSON.stringify({ ...output.counts, reports: { json: outJson, csv: outCsv }, apply }, null, 2));
