import { DESTINATION_ALLOWLIST, matchStandaloneDestination } from "./destination-allowlist.mjs";

const EVENT_TYPES = new Set(["destination", "regional", "state", "local"]);
const text = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const normalized = value => text(value).replace(/[^a-z0-9]+/g, " ").trim();
const validDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
  && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;

const CANONICAL_DESTINATION_GROUPS = new Map([
  ["tac", { groupName: "TAC", groupType: "TAC", ownerAssociationId: null }],
  ["asa-pro-am", { groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerAssociationId: "ASA" }],
  ["ibo-triple-crown", { groupName: "IBO Triple Crown", groupType: "IBO Triple Crown", ownerAssociationId: "IBO" }],
]);

export function inclusiveDurationDays(startDate, endDate = startDate) {
  if (!validDate(startDate) || !validDate(endDate) || endDate < startDate) return null;
  return Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000) + 1;
}

function hasCanonicalDestinationGroup(candidate) {
  const group = candidate?.group;
  if (!group || typeof group !== "object") return false;
  if (group.groupType === "destination" && nonEmpty(group.groupId)) return true;
  const canonical = CANONICAL_DESTINATION_GROUPS.get(text(group.groupId));
  return Boolean(canonical
    && group.groupName === canonical.groupName
    && group.groupType === canonical.groupType
    && (group.ownerAssociationId ?? null) === canonical.ownerAssociationId);
}

function possibleUnverifiedDestination(candidate, evidence) {
  const title = normalized(candidate?.sname);
  return evidence?.possibleDestination === true || evidence?.destinationIdentity != null
    || /\b(total archery challenge)\b/.test(title)
    || /\b(asa pro am|ibo triple crown|ibo world championship)\b/.test(title)
    || /\bvegas shoot\b/.test(title)
    || /\b(redding|nfaa national|us open|usat)\b/.test(title);
}

const nonEmpty = value => typeof value === "string" && value.trim().length > 0;

function associationIds(candidate) {
  return [
    ...(Array.isArray(candidate?.sanctioningAssociationIds) ? candidate.sanctioningAssociationIds : []),
    candidate?.group?.ownerAssociationId,
  ].filter(id => typeof id === "string" && id.trim());
}

function isRegional(candidate, evidence) {
  const title = normalized(candidate?.sname);
  const groupName = normalized(candidate?.group?.groupName);
  return /\b(regionals?|sectionals?)\b/.test(title)
    || /\b(regionals?|sectionals?)\b/.test(groupName)
    || evidence?.recognizedMultiStateCircuit === true;
}

function isState(candidate, evidence) {
  const title = normalized(candidate?.sname);
  const organizer = normalized(evidence?.organizerName);
  return /\bstate (championship|indoor|outdoor|3d|qualifier)\b/.test(title)
    || text(evidence?.eventLevel) === "state"
    || evidence?.officialStateAssociation === true
    || (evidence?.associationCatalogIds instanceof Set
      && associationIds(candidate).some(id => evidence.associationCatalogIds.has(id) && evidence.stateAssociationIds?.has(id)))
    || (evidence?.stateAssociationIds instanceof Set && associationIds(candidate).some(id => evidence.stateAssociationIds.has(id)))
    || /\bstate archery association\b/.test(organizer);
}

/** Classifies a Shoot using its V2 relationships plus transient source-confirmed evidence. */
export function classifyEvent(candidate = {}, evidence = {}) {
  const durationDays = inclusiveDurationDays(candidate.date, candidate.endDate || candidate.date);
  const standaloneDestination = matchStandaloneDestination(candidate, evidence);
  const destinationMatch = hasCanonicalDestinationGroup(candidate) || Boolean(standaloneDestination);
  let eventType = "local";
  if (destinationMatch) eventType = "destination";
  else if (isRegional(candidate, evidence)) eventType = "regional";
  else if (isState(candidate, evidence)) eventType = "state";

  const reviewFlags = !destinationMatch && possibleUnverifiedDestination(candidate, evidence)
    ? ["destination_identity_unverified"]
    : [];
  return {
    eventType,
    isDestination: eventType === "destination",
    durationDays,
    reviewFlags,
    destinationIdentityId: standaloneDestination?.identityId ?? null,
  };
}

export { EVENT_TYPES, DESTINATION_ALLOWLIST };
