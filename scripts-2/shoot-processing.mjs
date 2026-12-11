import { applyEventClassification, validateV2Candidate } from "./candidate-validator.mjs";
import { structuralVenueId } from "./insert-only.mjs";
import { shootIdBase } from "./shoot-id.mjs";
import { localDateOnly, shootExpiration } from "./shoot-expiration.mjs";

const cleanOptionalText = value => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed || null;
};

function normalizeScheduleTime(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) return trimmed;
  const match = trimmed.match(/^(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)$/i);
  if (!match) return trimmed;
  let hour = Number(match[1]);
  if (hour < 1 || hour > 12) return trimmed;
  const meridiem = match[3].toLowerCase().replaceAll(".", "");
  if (meridiem === "am") hour = hour === 12 ? 0 : hour;
  else hour = hour === 12 ? 12 : hour + 12;
  return `${String(hour).padStart(2, "0")}:${match[2] || "00"}`;
}

/**
 * Prepare one source-adapted Shoot candidate for validation/review.
 * Source adapters must provide normalized V2 field names and must never infer
 * organizing Venue identity from eventLocation. This function does not assign
 * venueId, geocode, or resolve catalog relationships.
 */
export function processShootCandidate(input, { classificationEvidence } = {}) {
  const candidate = input && typeof input === "object" && !Array.isArray(input)
    ? structuredClone(input)
    : input;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { status: "needs_review", candidate, reasons: ["Candidate must be an object"] };
  }

  candidate.sname = cleanOptionalText(candidate.sname);
  candidate.venueId = cleanOptionalText(candidate.venueId);
  candidate.orgId = cleanOptionalText(candidate.orgId);
  if (candidate.group && typeof candidate.group === "object") candidate.group.ownerID = cleanOptionalText(candidate.group.ownerID);
  candidate.date = cleanOptionalText(candidate.date);
  candidate.endDate = cleanOptionalText(candidate.endDate);
  candidate.description = cleanOptionalText(candidate.description);
  candidate.entryFee = cleanOptionalText(candidate.entryFee);
  candidate.registrationUrl = cleanOptionalText(candidate.registrationUrl);
  for (const field of ["shootType", "shootFormat"]) {
    if (candidate[field] != null) {
      candidate[field] = Array.isArray(candidate[field])
        ? [...new Set(candidate[field].map(cleanOptionalText).filter(value => typeof value === "string"))]
        : candidate[field];
      if (Array.isArray(candidate[field]) && candidate[field].length === 0) delete candidate[field];
    }
  }
  if (Array.isArray(candidate.schedule)) {
    candidate.schedule = candidate.schedule.map(entry => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
      const normalized = { ...entry };
      for (const field of ["date", "label"]) {
        if (typeof normalized[field] === "string") normalized[field] = cleanOptionalText(normalized[field]);
      }
      for (const field of ["startTime", "endTime"]) {
        if (typeof normalized[field] === "string") normalized[field] = normalizeScheduleTime(normalized[field]);
      }
      return normalized;
    });
    if (candidate.schedule.length === 0) delete candidate.schedule;
  }
  candidate.isVerified ??= false;
  candidate.isLeague ??= false;
  candidate.sanctioningAssociationIds ??= [];

  if (candidate.eventLocation && typeof candidate.eventLocation === "object" && !Array.isArray(candidate.eventLocation)) {
    for (const field of ["name", "address", "city", "state", "zip"]) {
      candidate.eventLocation[field] = cleanOptionalText(candidate.eventLocation[field]);
    }
  }

  if (classificationEvidence !== undefined) candidate.classificationEvidence = classificationEvidence;
  applyEventClassification(candidate);

  // Venue organizers retain the exact established formula. Association
  // organizers use the reserved typed namespace. Incomplete identity remains
  // unset; no organizer is inferred from physical location or other links.
  if (!candidate.shootId) {
    const generatedShootId = shootIdBase(candidate);
    if (generatedShootId) candidate.shootId = generatedShootId;
  }

  const reasons = validateV2Candidate(candidate, "Shoot");
  return {
    status: reasons.length ? "needs_review" : "ready",
    candidate,
    reasons,
    reviewFlags: candidate.classificationReviewFlags || [],
  };
}

/** Normalize and validate a source-confirmed Venue without inventing identity. */
export function processVenueCandidate(input) {
  const candidate = input && typeof input === "object" && !Array.isArray(input)
    ? structuredClone(input)
    : input;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { status: "needs_review", candidate, reasons: ["Candidate must be an object"] };
  }

  candidate.vname = cleanOptionalText(candidate.vname);
  candidate.isClaimed ??= false;
  for (const field of ["amenities", "rangeType"]) {
    if (candidate[field] == null) candidate[field] = [];
    else if (Array.isArray(candidate[field])) {
      const normalized = candidate[field].map(value => typeof value === "string" ? value.trim() : value)
        .filter(value => typeof value !== "string" || value);
      candidate[field] = [...new Set(normalized)];
    }
  }
  if (candidate.location && typeof candidate.location === "object" && !Array.isArray(candidate.location)) {
    for (const field of ["address", "city", "state", "zip"]) {
      candidate.location[field] = cleanOptionalText(candidate.location[field]);
    }
  }
  if (!candidate.venueId) {
    candidate.venueId = structuralVenueId(candidate.vname, candidate.location?.city, candidate.location?.state);
  }

  const reasons = validateV2Candidate(candidate, "Venue");
  return { status: reasons.length ? "needs_review" : "ready", candidate, reasons };
}

/** Normalize a source-confirmed Organization; ownership remains unclaimed for new records. */
export function processOrganizationCandidate(input) {
  const candidate = input && typeof input === "object" && !Array.isArray(input)
    ? structuredClone(input)
    : input;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { status: "needs_review", candidate, reasons: ["Candidate must be an object"] };
  }
  candidate.orgId = cleanOptionalText(candidate.orgId);
  candidate.orgName = cleanOptionalText(candidate.orgName);
  candidate.acronym = cleanOptionalText(candidate.acronym) ?? "";
  candidate.accOwner ??= "";
  candidate.isClaimed ??= false;
  const reasons = validateV2Candidate(candidate, "Organization");
  return { status: reasons.length ? "needs_review" : "ready", candidate, reasons };
}

function processShootRecord(record, forceReview = false) {
  const wrapped = record?.normalizedCandidate && typeof record.normalizedCandidate === "object";
  if (forceReview && !wrapped && (record?.status || record?.reasons) && !Object.hasOwn(record, "sname")) return record;
  const sourceCandidate = wrapped ? record.normalizedCandidate : record;
  const result = processShootCandidate(sourceCandidate);
  const previousReasons = Array.isArray(record?.reasons) ? record.reasons : [];
  const reasons = [...new Set([...previousReasons, ...result.reasons])];
  const mustReview = forceReview || record?.status === "needs_review" || record?.status === "review" || result.status !== "ready";
  const classificationReviewFlags = result.reviewFlags;
  const normalizedCandidate = result.candidate;
  if (!wrapped && !mustReview) return normalizedCandidate;
  const output = {
    ...(wrapped ? record : {}),
    status: mustReview ? "needs_review" : "valid",
    reasons: mustReview ? reasons : [],
    normalizedCandidate,
  };
  if (classificationReviewFlags.length) output.classificationReviewFlags = classificationReviewFlags;
  else delete output.classificationReviewFlags;
  return output;
}

/** Process both importable and already-incomplete Shoot records before reporting. */
export function processShootCollections(validRecords = [], reviewRecords = [], { today = localDateOnly() } = {}) {
  const valid = [], review = [], expiredRecords = [];
  const routeByExpiration = record => {
    const candidate = record?.normalizedCandidate || record;
    const expiration = shootExpiration(candidate, today);
    if (expiration.status !== "expired") return false;
    expiredRecords.push({ ...record, status: "discarded", reasons: [...new Set([...(record?.reasons || []), expiration.reason])] });
    return true;
  };
  for (const record of validRecords) {
    if (routeByExpiration(record)) continue;
    const processed = processShootRecord(record);
    if (processed?.status === "needs_review") review.push(processed);
    else valid.push(processed);
  }
  for (const record of reviewRecords) {
    if (routeByExpiration(record)) continue;
    review.push(processShootRecord(record, true));
  }
  const destinationReviewRecords = [...valid, ...review]
    .filter(record => record?.classificationReviewFlags?.length)
    .map(record => {
      const candidate = record.normalizedCandidate || record;
      return {
        sourceUrl: candidate.source?.url ?? record.sourceUrl ?? null,
        sourceId: candidate.source?.externalId ?? record.sourceId ?? null,
        eventType: candidate.eventType ?? null,
        flags: record.classificationReviewFlags,
      };
    });
  return { validRecords: valid, reviewRecords: review, destinationReviewRecords, expiredRecords };
}

function processVenueRecord(record, forceReview = false) {
  const wrapped = record?.normalizedCandidate && typeof record.normalizedCandidate === "object";
  if (forceReview && !wrapped && (record?.status || record?.reasons) && !Object.hasOwn(record, "vname")) return record;
  const result = processVenueCandidate(wrapped ? record.normalizedCandidate : record);
  const previousReasons = Array.isArray(record?.reasons) ? record.reasons : [];
  const reasons = [...new Set([...previousReasons, ...result.reasons])];
  const mustReview = forceReview || record?.status === "needs_review" || result.status !== "ready";
  if (!wrapped && !mustReview) return result.candidate;
  return {
    ...(wrapped ? record : {}),
    status: mustReview ? "needs_review" : "valid",
    reasons: mustReview ? reasons : [],
    normalizedCandidate: result.candidate,
  };
}

/** Process importable and review Venue candidates without inferring identities. */
export function processVenueCollections(validRecords = [], reviewRecords = []) {
  const valid = [], review = [];
  for (const record of validRecords) {
    const processed = processVenueRecord(record);
    if (processed?.status === "needs_review") review.push(processed);
    else valid.push(processed);
  }
  for (const record of reviewRecords) {
    const processed = processVenueRecord(record, true);
    if (processed?.normalizedCandidate || processed?.vname) review.push(processed);
    else review.push(record);
  }
  return { validRecords: valid, reviewRecords: review };
}

const identityText = value => String(value ?? "").normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
const comparableContact = value => String(value ?? "").trim().toLowerCase().replace(/\/+$/, "");

function venueSourceReferences(source = {}) {
  const primary = {
    name: source.name ?? null,
    url: source.url ?? null,
    externalId: source.externalId ?? null,
  };
  const related = Array.isArray(source.relatedSources) ? source.relatedSources : [];
  return [primary, ...related].filter(item => item.name || item.url || item.externalId);
}

function sourceReferenceKey(source) {
  return [source.name, source.url, source.externalId].map(value => String(value ?? "").trim().toLowerCase()).join("|");
}

function venueMergeConflicts(left, right) {
  const conflicts = [];
  const compareText = (field, a, b) => {
    const hasA = a != null && String(a).trim() !== "";
    const hasB = b != null && String(b).trim() !== "";
    if (hasA && hasB && identityText(a) !== identityText(b)) conflicts.push(field);
  };
  compareText("Venue name", left.vname, right.vname);
  compareText("city", left.location?.city, right.location?.city);
  compareText("state", left.location?.state, right.location?.state);
  compareText("street address", left.location?.address, right.location?.address);
  compareText("ZIP code", left.location?.zip, right.location?.zip);
  if (left.venueType != null && right.venueType != null && left.venueType !== right.venueType) {
    const rangeFacilityComplementsOrganization = (left.venueType === "Range" && right.venueType !== "Range" && (left.rangeType || []).length)
      || (right.venueType === "Range" && left.venueType !== "Range" && (right.rangeType || []).length);
    if (!rangeFacilityComplementsOrganization) conflicts.push("venueType");
  }
  compareText("account owner", left.accOwner, right.accOwner);

  for (const field of ["phone", "email", "website"]) {
    const a = left.contact?.[field], b = right.contact?.[field];
    if (a && b && comparableContact(a) !== comparableContact(b)) conflicts.push(`contact.${field}`);
  }
  if (left.isClaimed === true || right.isClaimed === true) conflicts.push("isClaimed");

  const l = left.location || {}, r = right.location || {};
  if (Number.isFinite(l.lat) && Number.isFinite(r.lat) && (l.lat !== r.lat || l.lng !== r.lng)) conflicts.push("coordinates");
  return [...new Set(conflicts)];
}

function mergeVenueCandidates(candidates) {
  const merged = structuredClone(candidates[0]);
  merged.location ||= { address: null, city: null, state: null, zip: null, lat: null, lng: null };
  const refs = candidates.flatMap(candidate => venueSourceReferences(candidate.source));
  const primary = refs.shift() || { name: null, url: null, externalId: null };
  const relatedSources = [...new Map(refs.map(source => [sourceReferenceKey(source), source])).values()]
    .filter(source => sourceReferenceKey(source) !== sourceReferenceKey(primary));
  const existingRelated = candidates.flatMap(candidate => candidate.source?.relatedSources || []);
  merged.source = {
    ...structuredClone(candidates[0].source || {}),
    ...primary,
    relatedSources: [...new Map([...existingRelated, ...relatedSources].map(source => [sourceReferenceKey(source), source])).values()]
      .filter(source => sourceReferenceKey(source) !== sourceReferenceKey(primary)),
    relatedExternalIds: [...new Set(candidates.flatMap(candidate => candidate.source?.relatedExternalIds || []).filter(Boolean))]
      .filter(id => id !== primary.externalId),
  };

  for (const candidate of candidates.slice(1)) {
    for (const field of ["address", "city", "state", "zip", "lat", "lng"]) {
      if ((merged.location?.[field] == null || merged.location[field] === "") && candidate.location?.[field] != null) {
        merged.location[field] = candidate.location[field];
      }
    }
    if (merged.venueType == null || (merged.venueType === "Range" && candidate.venueType && candidate.venueType !== "Range")) {
      merged.venueType = candidate.venueType ?? merged.venueType;
    }
    if (!merged.accOwner && candidate.accOwner) merged.accOwner = candidate.accOwner;
    merged.rangeType = [...new Set([...(merged.rangeType || []), ...(candidate.rangeType || [])])];
    merged.amenities = [...new Set([...(merged.amenities || []), ...(candidate.amenities || [])])];
    merged.sanctioningAssociationIds = [...new Set([
      ...(merged.sanctioningAssociationIds || []), ...(candidate.sanctioningAssociationIds || []),
    ])];
    merged.contact ||= {};
    for (const field of ["phone", "email", "website"]) {
      if (!merged.contact[field] && candidate.contact?.[field]) merged.contact[field] = candidate.contact[field];
    }
    merged.contact.socials = [...new Map([
      ...(merged.contact.socials || []), ...(candidate.contact?.socials || []),
    ].map(item => [`${comparableContact(item.name)}|${comparableContact(item.url)}`, item])).values()];
  }
  merged.isClaimed = false;
  return merged;
}

/**
 * Consolidate source-confirmed Venue candidates without trusting ID equality
 * alone. Compatible records retain all source references; conflicting
 * identities or attributes are returned individually for human review.
 */
export function consolidateVenueCandidates(inputs = []) {
  const groups = new Map();
  const reviewRecords = [];
  for (const input of inputs) {
    const result = processVenueCandidate(input);
    const candidate = result.candidate;
    if (!candidate?.venueId) {
      reviewRecords.push({ status: "needs_review", reasons: result.reasons, normalizedCandidate: candidate });
      continue;
    }
    const group = groups.get(candidate.venueId) || [];
    group.push({ candidate, reasons: result.reasons });
    groups.set(candidate.venueId, group);
  }

  const validRecords = [];
  let consolidatedCount = 0;
  for (const [venueId, entries] of groups) {
    const candidates = entries.map(entry => entry.candidate);
    if (candidates.length === 1) {
      const entry = entries[0];
      if (entry.reasons.length) reviewRecords.push({ status: "needs_review", reasons: entry.reasons, normalizedCandidate: entry.candidate });
      else validRecords.push(entry.candidate);
      continue;
    }
    const conflicts = candidates.slice(1).flatMap(candidate => venueMergeConflicts(candidates[0], candidate));
    if (conflicts.length) {
      const reasons = [`Conflicting source data for Venue ${venueId}: ${[...new Set(conflicts)].join(", ")}`];
      reviewRecords.push(...entries.map(entry => ({ status: "needs_review", reasons: [...new Set([...entry.reasons, ...reasons])], normalizedCandidate: entry.candidate })));
      continue;
    }
    const merged = mergeVenueCandidates(candidates);
    const result = processVenueCandidate(merged);
    if (result.status === "ready") {
      validRecords.push(result.candidate);
      consolidatedCount++;
    } else {
      reviewRecords.push({ status: "needs_review", reasons: result.reasons, normalizedCandidate: result.candidate });
    }
  }
  return { validRecords, reviewRecords, consolidatedCount };
}
