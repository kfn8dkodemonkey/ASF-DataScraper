import fs from "node:fs/promises";
import path from "node:path";
import { resolveLocationCoordinates } from "./location-utils.mjs";
import { applyEventClassification, validateV2Candidate, validateV2Group } from "./candidate-validator.mjs";
import { isValidShootId, shootIdBase } from "./shoot-id.mjs";
import { shootExpiration } from "./shoot-expiration.mjs";
async function geocodeLocation(location, label) {
  if (!location) return;
  if (Number.isFinite(location.lat) && Number.isFinite(location.lng)) return;
  const hasCityState = typeof location.city === "string" && typeof location.state === "string"
    && location.city.trim() && location.state.trim()
    && !/^(?:tbd|unknown|n\/a)$/i.test(`${location.city} ${location.state}`);
  if (!hasCityState && !location.address) {
    // Null coordinates are valid only for genuinely unknown locations. A
    // populated location object with no usable address/city/state is not null.
    throw new Error(`${label} location is present but lacks a geocodable address or city/state`);
  }
  const coords = await resolveLocationCoordinates(location);
  if (!coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) {
    throw new Error(`${label} location with known address or city/state could not be geocoded`);
  }
  location.lat = coords.lat; location.lng = coords.lng;
}

async function ensureCoordinates(candidate, label) {
  if (label === "Venue") await geocodeLocation(candidate.location, "Venue");
  if (label === "Shoot") await geocodeLocation(candidate.eventLocation, "Shoot");
}

async function logCandidateFailure(label, filter, candidate, error) {
  const directory = path.resolve(process.cwd(), "scripts-2", "review_log", "candidate-write-review");
  await fs.mkdir(directory, { recursive: true });
  const record = { status: "needs_review", label, key: filter, reasons: [error.message], normalizedCandidate: candidate, loggedAt: new Date().toISOString() };
  const jsonPath = path.join(directory, "records.json");
  let records = [];
  try { records = JSON.parse(await fs.readFile(jsonPath, "utf8")); } catch (readError) { if (readError.code !== "ENOENT") throw readError; }
  records.push(record);
  await fs.writeFile(jsonPath, `${JSON.stringify(records, null, 2)}\n`);
  const csvPath = path.join(directory, "records.csv");
  const cell = value => `"${String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, '""')}"`;
  const header = ["status", "label", "sourceUrl", "sourceId", "reasons", "normalizedCandidate"].map(cell).join(",");
  try { await fs.access(csvPath); } catch { await fs.writeFile(csvPath, `${header}\r\n`); }
  const row = [record.status, label, candidate?.source?.url, candidate?.source?.externalId, record.reasons, candidate].map(cell).join(",");
  await fs.appendFile(csvPath, `${row}\r\n`);
}

export async function insertOnly(Model, filter, candidate, label) {
  if (label === "Shoot" && shootExpiration(candidate).status === "expired") {
    return { inserted: false, expired: true, status: "expired", differences: [] };
  }
  if (label === "Shoot") applyEventClassification(candidate);
  const required = label === "Venue"
    ? [candidate?.vname]
    : label === "Shoot" ? [candidate?.sname, candidate?.date]
      : label === "Organization" ? [candidate?.orgId, candidate?.orgName] : [];
  const hasVenueOrganizer = typeof candidate?.venueId === "string" && Boolean(candidate.venueId.trim());
  const hasOrgOrganizer = typeof candidate?.orgId === "string" && Boolean(candidate.orgId.trim());
  const hasOneShootOrganizer = hasVenueOrganizer !== hasOrgOrganizer;
  if (required.some(value => typeof value !== "string" || !value.trim())) {
    const error = new Error(label === "Venue"
      ? "Venue ID requires Venue name, city, and state; candidate sent to review"
      : "Shoot ID requires event name, date, and one organizer reference; candidate sent to review");
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  if (label === "Shoot" && Object.hasOwn(candidate || {}, "associationId")) {
    const error = new Error("Shoot organizer associationId is no longer supported; use orgId");
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  if (label === "Shoot" && !hasOneShootOrganizer) {
    const error = new Error("Shoot requires exactly one organizing Venue venueId or Organization orgId");
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  if (label === "Venue" && !venueIdentityIsValid(candidate)) {
    const error = new Error("Venue ID requires and must match cleaned Venue name + city + state");
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  if (label === "Organization") {
    const collision = await Model.db.collection("venues").findOne({ venueId: candidate.orgId });
    if (collision) {
      const error = new Error(`Organization orgId ${candidate.orgId} collides with an existing Venue venueId`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
    if (candidate.organizationType === "Association" && candidate.parentID) {
      const parent = await Model.db.collection("organizations").findOne({ orgId: candidate.parentID, organizationType: "Association" });
      if (!parent) {
        const error = new Error(`Organization parentID ${candidate.parentID} must resolve to an Association Organization`);
        await logCandidateFailure(label, filter, candidate, error);
        return { inserted: false, differences: [], needsReview: true, error: error.message };
      }
    }
  }
  if (label === "Shoot") {
    if (hasVenueOrganizer) {
      const venue = await Model.db.collection("venues").findOne({ venueId: candidate.venueId });
      if (!venue || candidate.venueId !== structuralVenueId(venue.vname, venue.location?.city, venue.location?.state)) {
        const error = new Error("Shoot venueId must reference a Venue whose ID matches its Venue name, city, and state");
        await logCandidateFailure(label, filter, candidate, error);
        return { inserted: false, differences: [], needsReview: true, error: error.message };
      }
    } else {
      const resolution = await resolveOrganizationOwner(Model.db, candidate.orgId);
      if (resolution.status !== "resolved") {
        const error = new Error(`Shoot orgId ${candidate.orgId} must resolve to exactly one Venue or Organization (${resolution.status})`);
        await logCandidateFailure(label, filter, candidate, error);
        return { inserted: false, differences: [], needsReview: true, error: error.message };
      }
    }
  }
  if (label === "Shoot" && !isValidShootId(candidate.shootId, candidate)) {
    const error = new Error("Shoot ID must use the event name, date, and typed organizer identity, with only a valid multi-location suffix");
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  const orgIds = candidate?.sanctioningAssociationIds || [];
  if (orgIds.length) {
    const db = Model.db;
    const found = await db.collection("organizations").find({ orgId: { $in: orgIds } }, { projection: { orgId: 1, organizationType: 1 } }).toArray();
    const present = new Set(found.filter(record => record.organizationType === "Association").map(record => record.orgId));
    const missing = orgIds.filter(id => typeof id !== "string" || !present.has(id));
    if (missing.length) {
      const error = new Error(`Sanctioning references must resolve to Organizations classified as Association: ${missing.join(", ")}`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  if (label === "Shoot" && candidate?.group?.groupId) {
    const group = await Model.db.collection("shootGroups").findOne({ groupId: candidate.group.groupId });
    const metadataMatches = group
      && group.groupName === candidate.group.groupName
      && (group.groupType ?? null) === (candidate.group.groupType ?? null)
      && group.ownerID === candidate.group.ownerID;
    if (!metadataMatches) {
      const error = new Error(`Shoot group ${candidate.group.groupId} is missing or its metadata does not match the canonical catalog`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
    const groupOwner = await resolveOrganizationOwner(Model.db, candidate.group.ownerID);
    if (groupOwner.status !== "resolved") {
      const error = new Error(`ShootGroup ownerID ${candidate.group.ownerID} is ${groupOwner.status}`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  try { await ensureCoordinates(candidate, label); }
  catch (error) {
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  if (["Venue", "Shoot", "Organization"].includes(label)) {
    const reasons = validateV2Candidate(candidate, label);
    if (reasons.length) {
      const error = new Error(reasons.join("; "));
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  // Shoot IDs are assigned by the preview pass. Apply must preserve that ID;
  // if it conflicts with stored data, send the candidate for review instead.
  let existing = label === "Shoot" ? null : await Model.findOne(filter).lean()
  if (existing) {
    if (label === "Venue") return updateUnclaimedVenue(Model.collection, filter, existing, candidate);
    if (label === "Organization") return updateUnclaimedOrganization(Model.collection, filter, existing, candidate);
    const differences = Object.keys(candidate).filter(key =>
      JSON.stringify(existing[key] ?? null) !== JSON.stringify(candidate[key] ?? null)
    )
    console.info(JSON.stringify({ status: "existing", label, key: filter, differingFields: differences }))
    return { inserted: false, differences }
  }

  if (label === "Shoot" && candidate?.sname && candidate?.date && hasOneShootOrganizer) {
    const organizerFilter = hasVenueOrganizer ? { venueId: candidate.venueId } : { orgId: candidate.orgId };
    const matches = await Model.find({ sname: candidate.sname, date: candidate.date, ...organizerFilter, shootId: { $ne: candidate.shootId } }).lean()
    const candidateLocation = candidate.eventLocation
    const normalizeLocation = location => location ? [location.name, location.address, location.city, location.state, location.zip].map(value => String(value ?? "").trim().toLowerCase()).join("|") : ""
    const duplicate = matches.find(record => normalizeLocation(record.eventLocation) === normalizeLocation(candidateLocation))
    if (duplicate) {
      const error = new Error(`Possible duplicate Shoot ${duplicate.shootId} matches event, date, Venue, and location`)
      await logCandidateFailure(label, filter, candidate, error)
      return { inserted: false, differences: [], needsReview: true, error: error.message, duplicateShootId: duplicate.shootId }
    }
    const collision = matches.find(record => normalizeLocation(record.eventLocation) !== normalizeLocation(candidateLocation));
    if (collision) {
      const error = new Error(`Preview Shoot ID ${candidate.shootId} conflicts with a different stored location (${collision.shootId}); regenerate preview IDs and review the candidate`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message, conflictingShootId: collision.shootId };
    }
  }

  try {
    const persistableCandidate = { ...candidate };
    delete persistableCandidate.classificationEvidence;
    delete persistableCandidate.classificationReviewFlags;
    await Model.create(persistableCandidate)
    return ["Venue", "Organization"].includes(label)
      ? { inserted: true, updated: false, skipped: false, failed: false, status: "inserted", differences: [] }
      : { inserted: true, differences: [] }
  } catch (error) {
    if (error?.name === "ValidationError" || error?.name === "CastError") {
      await logCandidateFailure(label, filter, candidate, error)
      return { inserted: false, differences: [], needsReview: true, error: error.message }
    }
    if (error?.code !== 11000) throw error
    const racedRecord = await Model.findOne(filter).lean()
    if (!racedRecord) throw error
    if (label === "Venue") return updateUnclaimedVenue(Model.collection, filter, racedRecord, candidate);
    if (label === "Organization") return updateUnclaimedOrganization(Model.collection, filter, racedRecord, candidate);
    const differences = Object.keys(candidate).filter(key =>
      JSON.stringify(racedRecord[key] ?? null) !== JSON.stringify(candidate[key] ?? null)
    )
    console.info(JSON.stringify({ status: "existing", label, key: filter, differingFields: differences }))
    return { inserted: false, differences }
  }
}

const VENUE_OWNERSHIP_FIELDS = new Set(["_id", "venueId", "isClaimed", "accOwner", "createdAt"]);

/** Build a sparse update from valid source values, retaining absent values. */
export function venueUpdateFields(existing, candidate) {
  const set = {};
  const add = (value, prefix = "") => {
    for (const [key, next] of Object.entries(value || {})) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!prefix && VENUE_OWNERSHIP_FIELDS.has(key)) continue;
      if (next === null || next === undefined || next === "") continue;
      if (Array.isArray(next)) {
        if (next.length) {
          const [root, ...parts] = path.split(".");
          let before = existing?.[root];
          for (const part of parts) before = before?.[part];
          const combined = [...(Array.isArray(before) ? before : []), ...next];
          set[path] = [...new Map(combined.map(value => [JSON.stringify(value), value])).values()];
        }
      } else if (typeof next === "object" && !(next instanceof Date)) {
        add(next, path);
      } else {
        set[path] = next;
      }
    }
  };
  add(candidate);
  for (const key of Object.keys(set)) {
    const [root, ...parts] = key.split(".");
    let before = existing?.[root];
    for (const part of parts) before = before?.[part];
    if (JSON.stringify(before ?? null) === JSON.stringify(set[key] ?? null)) delete set[key];
  }
  return set;
}

const ORGANIZATION_OWNERSHIP_FIELDS = new Set(["_id", "orgId", "organizationType", "isClaimed", "accOwner", "createdAt", "updatedAt"]);

export function organizationUpdateFields(existing, candidate) {
  const set = {};
  const add = (value, prefix = "") => {
    for (const [key, next] of Object.entries(value || {})) {
      const field = prefix ? `${prefix}.${key}` : key;
      if (!prefix && ORGANIZATION_OWNERSHIP_FIELDS.has(key)) continue;
      if (next === null || next === undefined || next === "") continue;
      if (Array.isArray(next)) {
        if (next.length) {
          const [root, ...parts] = field.split(".");
          let before = existing?.[root];
          for (const part of parts) before = before?.[part];
          set[field] = [...new Map([...(Array.isArray(before) ? before : []), ...next].map(value => [JSON.stringify(value), value])).values()];
        }
      } else if (typeof next === "object" && !(next instanceof Date)) add(next, field);
      else set[field] = next;
    }
  };
  add(candidate);
  for (const key of Object.keys(set)) {
    const [root, ...parts] = key.split(".");
    let before = existing?.[root];
    for (const part of parts) before = before?.[part];
    if (JSON.stringify(before ?? null) === JSON.stringify(set[key] ?? null)) delete set[key];
  }
  return set;
}

async function updateUnclaimedVenue(collection, filter, existing, candidate) {
  if (existing.isClaimed !== false) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
  const $set = venueUpdateFields(existing, candidate);
  if (!Object.keys($set).length) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
  const result = await collection.updateOne({ ...filter, isClaimed: false }, { $set });
  if (result.matchedCount === 1) return { inserted: false, updated: result.modifiedCount === 1, skipped: result.modifiedCount !== 1, failed: false, status: result.modifiedCount === 1 ? "updated" : "skipped", differences: [] };
  const current = await collection.findOne(filter);
  if (current?.isClaimed === true) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
  return { inserted: false, updated: false, skipped: true, failed: true, status: "failed", differences: [] };
}

async function updateUnclaimedOrganization(collection, filter, existing, candidate) {
  if (existing.isClaimed !== false) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
  const $set = organizationUpdateFields(existing, candidate);
  if (!Object.keys($set).length) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
  const result = await collection.updateOne({ ...filter, isClaimed: false }, { $set });
  if (result.matchedCount === 1) return { inserted: false, updated: result.modifiedCount === 1, skipped: result.modifiedCount !== 1, failed: false, status: result.modifiedCount === 1 ? "updated" : "skipped", differences: [] };
  const current = await collection.findOne(filter);
  if (current?.isClaimed === true) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
  return { inserted: false, updated: false, skipped: true, failed: true, status: "failed", differences: [] };
}

function shootGroupUpdateFields(existing, candidate) {
  const set = {};
  for (const [key, value] of Object.entries(candidate || {})) {
    if (["_id", "groupId", "ownerID", "createdAt", "updatedAt"].includes(key) || value == null || value === "") continue;
    if (JSON.stringify(existing?.[key] ?? null) !== JSON.stringify(value)) set[key] = value;
  }
  return set;
}

export async function resolveOrganizationOwner(db, ownerID, { session } = {}) {
  if (typeof ownerID !== "string" || !ownerID.trim()) return { status: "unresolved", owner: null, ownerKind: null };
  const options = session ? { session } : undefined;
  const [venue, organization] = await Promise.all([
    db.collection("venues").findOne({ venueId: ownerID }, options),
    db.collection("organizations").findOne({ orgId: ownerID }, options),
  ]);
  if (venue && organization) return { status: "ambiguous", owner: null, ownerKind: null };
  if (!venue && !organization) return { status: "unresolved", owner: null, ownerKind: null };
  const owner = venue || organization;
  if (typeof owner.isClaimed !== "boolean") return { status: "invalid_claim_state", owner, ownerKind: venue ? "Venue" : "Organization" };
  return { status: "resolved", owner, ownerKind: venue ? "Venue" : "Organization" };
}

async function persistShootGroup(collection, filter, candidate) {
  const db = collection.s?.db;
  const client = db?.client;
  const write = async session => {
    const resolution = await resolveOrganizationOwner(db, candidate.ownerID, { session });
    if (resolution.status !== "resolved") return { inserted: false, updated: false, skipped: false, failed: true, needsReview: true, status: "needs_review", error: `ShootGroup ownerID ${candidate.ownerID} is ${resolution.status}`, differences: [] };
    if (resolution.owner.isClaimed) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
    const options = session ? { session } : undefined;
    const existing = await collection.findOne(filter, options);
    if (existing) {
      if (existing.ownerID !== candidate.ownerID) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: ["ownerID"] };
      const $set = shootGroupUpdateFields(existing, candidate);
      if (!Object.keys($set).length) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
      const result = await collection.updateOne({ ...filter, ownerID: candidate.ownerID }, { $set }, options);
      if (result.matchedCount !== 1) throw new Error(`ShootGroup ${candidate.groupId} changed during owner-protected update`);
      return { inserted: false, updated: result.modifiedCount === 1, skipped: result.modifiedCount !== 1, failed: false, status: result.modifiedCount === 1 ? "updated" : "skipped", differences: [] };
    }
    try {
      await collection.insertOne(candidate, options);
      return { inserted: true, updated: false, skipped: false, failed: false, status: "inserted", differences: [] };
    } catch (error) {
      if (error?.code === 11000) return { inserted: false, updated: false, skipped: true, failed: false, status: "skipped", differences: [] };
      throw error;
    }
  };
  if (!client?.startSession) return write(undefined);
  const session = client.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await write(session); });
    return result;
  } finally { await session.endSession(); }
}

export const sourceShootId = (eventName, date, venueId) => shootIdBase({ sname: eventName, date, venueId });
export const sourceOrganizationShootId = (eventName, date, orgId) => shootIdBase({ sname: eventName, date, orgId });
export const sourceAssociationShootId = sourceOrganizationShootId;

export function destinationFromDates(start, end = start) {
  const valid = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
    && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value
  if (!valid(start) || !valid(end) || end < start) return null
  return Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`) >= 3 * 86400000
}

export async function insertOnlyCollection(collection, filter, candidate, label, { apply = true } = {}) {
  if (!apply) return { inserted: false, updated: false, skipped: true, failed: false, status: "preview", differences: [] };
  if (label === "ShootGroup") {
    const reasons = validateV2Group(candidate);
    if (reasons.length) {
      const error = new Error(reasons.join("; "));
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  if (label === "Venue" && !venueIdentityIsValid(candidate)) {
    const error = new Error("Venue ID requires and must match cleaned Venue name + city + state");
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  if (label === "Organization") {
    const reasons = validateV2Candidate(candidate, label);
    if (reasons.length) {
      const error = new Error(reasons.join("; "));
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  const orgIds = Array.isArray(candidate?.sanctioningAssociationIds) ? candidate.sanctioningAssociationIds : [];
  if (orgIds.length) {
    const db = collection.s?.db;
    if (!db) throw new Error("Cannot validate Organization references: collection database is unavailable");
    const found = await db.collection("organizations").find({ orgId: { $in: orgIds } }, { projection: { orgId: 1, organizationType: 1 } }).toArray();
    const present = new Set(found.filter(record => record.organizationType === "Association").map(record => record.orgId));
    const missing = orgIds.filter(id => typeof id !== "string" || !present.has(id));
    if (missing.length) {
      const error = new Error(`Sanctioning references must resolve to Organizations classified as Association: ${missing.join(", ")}`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  const db = collection.s?.db;
  if (label === "Organization") {
    if (!db) throw new Error("Cannot validate Organization identity: collection database is unavailable");
    const venueCollision = await db.collection("venues").findOne({ venueId: candidate.orgId });
    if (venueCollision) {
      const error = new Error(`Organization orgId ${candidate.orgId} collides with a Venue venueId`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  if (label === "Organization" && candidate.organizationType === "Association" && candidate.parentID) {
    if (!db) throw new Error("Cannot validate Organization affiliation: collection database is unavailable");
    const parent = await db.collection("organizations").findOne({ orgId: candidate.parentID });
    if (!parent || parent.organizationType !== "Association") {
      const error = new Error(`Organization parentID ${candidate.parentID} must resolve to an Association Organization`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  if (label === "ShootGroup") {
    if (!db) throw new Error("Cannot validate ShootGroup owner: collection database is unavailable");
    const resolution = await resolveOrganizationOwner(db, candidate.ownerID);
    if (resolution.status !== "resolved") {
      const error = new Error(`ShootGroup ownerID ${candidate.ownerID} is ${resolution.status}`);
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  try { await ensureCoordinates(candidate, label); }
  catch (error) {
    await logCandidateFailure(label, filter, candidate, error);
    return { inserted: false, differences: [], needsReview: true, error: error.message };
  }
  if (label === "Venue") {
    const reasons = validateV2Candidate(candidate, "Venue");
    if (reasons.length) {
      const error = new Error(reasons.join("; "));
      await logCandidateFailure(label, filter, candidate, error);
      return { inserted: false, differences: [], needsReview: true, error: error.message };
    }
  }
  const existing = await collection.findOne(filter)
  if (existing) {
    if (label === "Venue") return updateUnclaimedVenue(collection, filter, existing, candidate);
    if (label === "Organization") return updateUnclaimedOrganization(collection, filter, existing, candidate);
    if (label === "ShootGroup") {
      return persistShootGroup(collection, filter, candidate);
    }
    const differences = Object.keys(candidate).filter(key =>
      JSON.stringify(existing[key] ?? null) !== JSON.stringify(candidate[key] ?? null)
    )
    console.info(JSON.stringify({ status: "existing", label, key: filter, differingFields: differences }))
    return { inserted: false, differences }
  }

  try {
    if (label === "ShootGroup") return persistShootGroup(collection, filter, candidate);
    await collection.insertOne(candidate)
    return ["Venue", "Organization", "ShootGroup"].includes(label)
      ? { inserted: true, updated: false, skipped: false, failed: false, status: "inserted", differences: [] }
      : { inserted: true, differences: [] }
  } catch (error) {
    if (error?.name === "ValidationError" || error?.name === "CastError") {
      await logCandidateFailure(label, filter, candidate, error)
      return { inserted: false, differences: [], needsReview: true, error: error.message }
    }
    if (error?.code !== 11000) throw error
    const racedRecord = await collection.findOne(filter)
    if (!racedRecord) throw error
    if (label === "Venue") return updateUnclaimedVenue(collection, filter, racedRecord, candidate);
    if (label === "Organization") return updateUnclaimedOrganization(collection, filter, racedRecord, candidate);
    if (label === "ShootGroup") {
      return persistShootGroup(collection, filter, candidate);
    }
    const differences = Object.keys(candidate).filter(key =>
      JSON.stringify(racedRecord[key] ?? null) !== JSON.stringify(candidate[key] ?? null)
    )
    console.info(JSON.stringify({ status: "existing", label, key: filter, differingFields: differences }))
    return { inserted: false, differences }
  }
}

// Deterministic structural identities required by the V2 scraper contract.
export function structuralId(...parts) {
  return parts.map(value => String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/[^a-z0-9]/g, "")).join("");
}

export function structuralVenueId(name, city, state) {
  if ([name, city, state].some(value => typeof value !== "string" || !value.trim() || /^(?:tbd|unknown|n\/a)$/i.test(value.trim()))) return null;
  return structuralId(name, city, state);
}

function venueIdentityIsValid(candidate) {
  const expected = structuralVenueId(candidate?.vname, candidate?.location?.city, candidate?.location?.state);
  return Boolean(expected && candidate?.venueId === expected);
}

export function structuralShootId(eventName, city, state, date, venueName) {
  const venueId = structuralVenueId(venueName, city, state);
  const validDate = typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00.000Z`)) && new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) === date;
  if (!eventName || typeof eventName !== "string" || !eventName.trim() || !validDate || !venueId) return null;
  return sourceShootId(eventName, date, venueId);
}

export function assignMultiLocationIds(records) {
  const groups = new Map();
  for (const record of records) {
    const candidate = record.normalizedCandidate || record;
    const baseId = shootIdBase(candidate);
    if (!baseId) continue;
    if (!groups.has(baseId)) groups.set(baseId, []);
    groups.get(baseId).push(candidate);
  }
  const duplicates = [];
  const discarded = new Set();
  for (const [baseId, candidates] of groups) {
    const locationKey = candidate => {
      const location = candidate.eventLocation;
      return location ? [location.name, location.address, location.city, location.state, location.zip].map(value => String(value ?? "").trim().toLowerCase()).join("|") : "";
    };
    const byLocation = new Map();
    for (const candidate of candidates) {
      const key = locationKey(candidate);
      if (!byLocation.has(key)) byLocation.set(key, []);
      byLocation.get(key).push(candidate);
    }
    for (const sameLocation of byLocation.values()) {
      for (const duplicate of sameLocation.slice(1)) {
        discarded.add(duplicate);
        duplicates.push({ status: "needs_review", reasons: ["Duplicate Shoot has the same event name, date, organizer, and event location"], normalizedCandidate: duplicate });
      }
    }
    const locations = [...byLocation.keys()].sort((left, right) => left.localeCompare(right));
    if (locations.length > 1) {
      const suffixByLocation = new Map(locations.map((location, index) => [location, index + 1]));
      for (const candidate of candidates) if (!discarded.has(candidate)) candidate.shootId = `${baseId}${suffixByLocation.get(locationKey(candidate))}`;
    }
  }
  if (duplicates.length) {
    const kept = records.filter(record => !discarded.has(record.normalizedCandidate || record));
    records.splice(0, records.length, ...kept);
  }
  return duplicates;
}
