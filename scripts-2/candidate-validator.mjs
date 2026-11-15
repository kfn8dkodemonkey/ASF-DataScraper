import { classifyEvent } from "./event-classifier.mjs";
import { isValidShootId, structuralId } from "./shoot-id.mjs";

const structuralVenueId = (name, city, state) => {
  if ([name, city, state].some(value => typeof value !== "string" || !value.trim() || /^(?:tbd|unknown|n\/a)$/i.test(value.trim()))) return null;
  return structuralId(name, city, state);
};
const isoDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
  && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;

/** Pure V2 shape and business-rule validation for normalized candidates. */
export function validateV2Candidate(candidate, kind) {
  const reasons = [];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return ["Candidate must be an object"];
  if (kind === "Venue") {
    const expected = structuralVenueId(candidate.vname, candidate.location?.city, candidate.location?.state);
    if (!expected || candidate.venueId !== expected) reasons.push("Venue requires source-confirmed name, city, state, and matching structural venueId");
    if (candidate.isClaimed !== false) reasons.push("New scraper Venues must set isClaimed:false");
    if (Object.hasOwn(candidate, "isVerified")) reasons.push("Venue must not include isVerified");
    if (candidate.location != null && Array.isArray(candidate.location)) reasons.push("Venue location must be one flat object or null");
    if (candidate.location?.city && candidate.location?.state && (!Number.isFinite(candidate.location.lat) || !Number.isFinite(candidate.location.lng))) reasons.push("Known Venue city/state require numeric coordinates before candidate is valid");
    if (candidate.venueType != null && !["Club", "Pro Shop", "Range", "Sporting Goods Store"].includes(candidate.venueType)) reasons.push("Venue venueType must be Club, Pro Shop, Range, or Sporting Goods Store");
    if (!Array.isArray(candidate.rangeType) || candidate.rangeType.some(value => !["Indoor", "Outdoor Target", "Outdoor Field", "3D"].includes(value))) reasons.push("Venue rangeType must contain supported source-confirmed range types");
    if (candidate.amenities != null && (!Array.isArray(candidate.amenities) || candidate.amenities.some(value => typeof value !== "string" || !value.trim()))) reasons.push("Venue amenities must be an array of non-empty source-confirmed strings");
    return reasons;
  }
  if (kind !== "Shoot") return [`Unsupported candidate kind: ${kind}`];
  applyEventClassification(candidate);
  const hasVenueOrganizer = typeof candidate.venueId === "string" && Boolean(candidate.venueId.trim());
  const hasAssociationOrganizer = typeof candidate.associationId === "string" && Boolean(candidate.associationId.trim());
  if (hasVenueOrganizer === hasAssociationOrganizer) reasons.push("Shoot requires exactly one organizing Venue venueId or Association associationId");
  if (candidate.associationId != null && (typeof candidate.associationId !== "string" || !candidate.associationId.trim())) reasons.push("associationId must be a non-empty canonical Association AssocID");
  if (!candidate.sname?.trim() || !isoDate(candidate.date) || hasVenueOrganizer === hasAssociationOrganizer) reasons.push("Shoot requires event name, valid ISO date, and exactly one organizer reference");
  if (candidate.endDate != null && (!isoDate(candidate.endDate) || candidate.endDate < candidate.date)) reasons.push("endDate must be a valid ISO date on or after date");
  if (candidate.eventType != null && !["local", "state", "regional", "destination"].includes(candidate.eventType)) reasons.push("eventType must be local, state, regional, or destination");
  if (candidate.eventType != null && candidate.isDestination !== (candidate.eventType === "destination")) reasons.push("isDestination must match eventType === destination");
  if (candidate.isVerified !== false) reasons.push("New scraper Shoots must set isVerified:false");
  if (candidate.isClaimed !== undefined) reasons.push("Shoot must not include isClaimed");
  if (typeof candidate.isLeague !== "boolean") reasons.push("New scraper Shoots must set isLeague to a Boolean");
  if (candidate.group != null) reasons.push(...validateV2Group(candidate.group).map(reason => `Invalid Shoot group: ${reason}`));
  if (candidate.sname && isoDate(candidate.date) && hasVenueOrganizer !== hasAssociationOrganizer
      && !isValidShootId(candidate.shootId, candidate)) reasons.push("shootId must use the event name, date, and typed organizer identity, with optional positive multi-location suffix");
  const location = candidate.eventLocation;
  if (location != null && (Array.isArray(location) || typeof location !== "object")) reasons.push("eventLocation must be one flat object or null");
  if (location && ("coordinates" in location || Object.values(location).some(value => Array.isArray(value) || (value && typeof value === "object")))) reasons.push("eventLocation must be a flat location object");
  if (location && (!Object.hasOwn(location, "name") || !Object.hasOwn(location, "address") || !Object.hasOwn(location, "city") || !Object.hasOwn(location, "state") || !Object.hasOwn(location, "zip") || !Object.hasOwn(location, "lat") || !Object.hasOwn(location, "lng"))) reasons.push("eventLocation must include name, address, city, state, zip, lat, and lng fields");
  if (location && ((location.city == null) !== (location.state == null) || (location.city != null && (!String(location.city).trim() || !String(location.state).trim() || /^(?:tbd|unknown|n\/a)$/i.test(`${location.city} ${location.state}`.trim()))))) reasons.push("eventLocation city and state must both be source-confirmed or both be null");
  if (location?.city && location?.state && (!Number.isFinite(location.lat) || !Number.isFinite(location.lng))) reasons.push("Known eventLocation city/state require numeric geocoded coordinates");
  if (location && location.name != null && typeof location.name !== "string") reasons.push("eventLocation name must be a source-provided string or null");
  if (Array.isArray(candidate.sanctioningAssociationIds) === false) reasons.push("sanctioningAssociationIds must be an array of canonical AssocID values");
  else if (candidate.sanctioningAssociationIds.some(id => typeof id !== "string" || !id.trim())) reasons.push("sanctioningAssociationIds must contain non-empty canonical AssocID strings");
  return reasons;
}

/** Classify a normalized Shoot in place; evidence remains available to review/reapply flows. */
export function applyEventClassification(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return candidate;
  const evidence = candidate.classificationEvidence || {};
  const classified = classifyEvent(candidate, evidence);
  candidate.eventType = classified.eventType;
  candidate.isDestination = classified.isDestination;
  candidate.durationDays = classified.durationDays;
  Object.defineProperty(candidate, "classificationReviewFlags", {
    value: classified.reviewFlags,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return candidate;
}

export function validateV2Group(candidate) {
  const reasons = [];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return ["ShootGroup must be an object"];
  if (typeof candidate.groupId !== "string" || !candidate.groupId.trim()) reasons.push("ShootGroup requires groupId");
  if (typeof candidate.groupName !== "string" || !candidate.groupName.trim()) reasons.push("ShootGroup requires groupName");
  if (candidate.groupType != null && !["league", "series", "destination", "assocLeague", "assocSeries", "assocCircuit", "localLeague", "localSeries", "localCircuit", "TAC", "R100", "ASA Pro/Am", "IBO Triple Crown"].includes(candidate.groupType)) reasons.push("ShootGroup groupType is not in the V2 catalog");
  if (candidate.ownerAssociationId != null && (typeof candidate.ownerAssociationId !== "string" || !candidate.ownerAssociationId.trim())) reasons.push("ownerAssociationId must be a canonical AssocID or null");
  return reasons;
}

export function moveInvalidCandidatesToReview(records, kind, reviewRecords) {
  const ready = [];
  for (const record of records) {
    const candidate = record?.normalizedCandidate || record;
    if (kind === "Shoot") applyEventClassification(candidate);
    const reasons = validateV2Candidate(candidate, kind);
    if (!reasons.length) { ready.push(record); continue; }
    const review = record?.normalizedCandidate
      ? { ...record, status: "needs_review", reasons: [...(record.reasons || []), ...reasons] }
      : { status: "needs_review", reasons, normalizedCandidate: candidate };
    reviewRecords.push(review);
  }
  records.splice(0, records.length, ...ready);
  return records;
}

export function moveInvalidGroupsToReview(records, reviewRecords) {
  const ready = [];
  for (const candidate of records) {
    const reasons = validateV2Group(candidate);
    if (!reasons.length) ready.push(candidate);
    else reviewRecords.push({ status: "needs_review", reasons, groupCandidate: candidate });
  }
  records.splice(0, records.length, ...ready);
  return records;
}
