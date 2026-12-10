import { EVENT_ORGANIZATION_SEEDS } from "../scrapers/organizations/seedEventOrganizations.mjs";
import { isValidShootId } from "../shoot-id.mjs";

const copy = value => {
  if (Array.isArray(value)) return value.map(copy);
  if (value instanceof Date) return new Date(value);
  if (!value || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copy(child)]));
};
const identityFields = new Set(["_id", "createdAt", "updatedAt"]);

function equivalent(left, right) {
  const clean = value => Object.fromEntries(Object.entries(value || {}).filter(([key]) => !identityFields.has(key)).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify(clean(left)) === JSON.stringify(clean(right));
}

const hasPath = (object, path) => path.split(".").every((part, index, parts) => {
  let value = object;
  for (const segment of parts.slice(0, index + 1)) value = value?.[segment];
  return value !== undefined;
});
const getPath = (object, path) => path.split(".").reduce((value, part) => value?.[part], object);
function setPath(object, path, value) {
  const parts = path.split(".");
  let target = object;
  while (parts.length > 1) target = target[parts.shift()] ??= {};
  target[parts[0]] = copy(value);
}
function deletePath(object, path) {
  const parts = path.split(".");
  let target = object;
  while (parts.length > 1) target = target?.[parts.shift()];
  if (target) delete target[parts[0]];
}
function changedPaths(before, after, prefix = "") {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const paths = [];
  for (const key of keys) {
    if (key === "_id" || key === "createdAt" || key === "updatedAt") continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const left = before?.[key], right = after?.[key];
    const plain = value => value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
    if (plain(left) || plain(right)) paths.push(...changedPaths(left || {}, right || {}, path));
    else if (JSON.stringify(left ?? null) !== JSON.stringify(right ?? null) || (left === undefined) !== (right === undefined)) paths.push(path);
  }
  return paths;
}

function migrateAssociation(record) {
  const migrated = copy(record);
  const oldId = migrated.AssocID;
  if (migrated.orgId && migrated.orgId !== oldId) return { record: migrated, conflict: `Association ${oldId} already has a different orgId ${migrated.orgId}` };
  migrated.orgId = oldId;
  migrated.orgName = migrated.orgName || migrated.assocName || "";
  migrated.organizationType = migrated.organizationType || "Association";
  migrated.isClaimed = typeof migrated.isClaimed === "boolean" ? migrated.isClaimed : false;
  migrated.accOwner = typeof migrated.accOwner === "string" ? migrated.accOwner : "";
  delete migrated.AssocID;
  delete migrated.assocName;
  if (migrated.organizationType !== "Association") return { record: migrated, conflict: `Legacy Association ${oldId} has non-Association classification` };
  if (!migrated.orgId || !migrated.orgName) return { record: migrated, conflict: `Legacy Association ${oldId} lacks an identifier or name` };
  return { record: migrated, oldId };
}

function resolveLegacyGroupOwner(groupId) {
  if (groupId === "tac") return "TAC";
  if (groupId === "r100") return "R100";
  if (groupId === "nfaa-collegiate-cup-2026") return "NFAA";
  return null;
}

export function buildOrganizationContractPlan({ associations = [], organizations = [], venues = [], shoots = [], shootGroups = [], eventOrganizationSeeds = EVENT_ORGANIZATION_SEEDS }) {
  const conflicts = [];
  const organizationInserts = [];
  const migratedOrganizations = new Map(organizations.map(record => [record.orgId, copy(record)]));
  const originalByOrgId = new Map(organizations.map(record => [record.orgId, record]));
  for (const [collection, records, field] of [["organizations", organizations, "orgId"], ["venues", venues, "venueId"], ["shoots", shoots, "shootId"], ["shootGroups", shootGroups, "groupId"], ["associations", associations, "AssocID"]]) {
    const seen = new Set();
    for (const record of records) {
      const id = record[field];
      if (typeof id !== "string" || !id.trim()) conflicts.push({ collection, id: id ?? null, reason: `Missing canonical ${field}` });
      else if (seen.has(id)) conflicts.push({ collection, id, reason: `Duplicate ${field}` });
      else seen.add(id);
    }
  }

  for (const old of associations) {
    const result = migrateAssociation(old);
    if (result.conflict) { conflicts.push({ collection: "associations", id: old.AssocID ?? old._id, reason: result.conflict }); continue; }
    const existing = originalByOrgId.get(result.record.orgId);
    if (existing) {
      if (!equivalent(existing, result.record)) conflicts.push({ collection: "organizations", id: result.record.orgId, reason: "Existing Organization conflicts with migrated Association data" });
      else migratedOrganizations.set(result.record.orgId, copy(existing));
    } else {
      organizationInserts.push(result.record);
      migratedOrganizations.set(result.record.orgId, result.record);
    }
  }

  for (const seed of eventOrganizationSeeds) {
    const existing = originalByOrgId.get(seed.orgId);
    if (existing) {
      if (!equivalent(existing, seed)) conflicts.push({ collection: "organizations", id: seed.orgId, reason: "Existing Organization conflicts with approved Event Organization seed" });
      else migratedOrganizations.set(seed.orgId, copy(existing));
    } else {
      organizationInserts.push(copy(seed));
      migratedOrganizations.set(seed.orgId, copy(seed));
    }
  }

  const venueIds = new Set(venues.map(record => record.venueId));
  const orgIds = new Set(migratedOrganizations.keys());
  for (const id of orgIds) if (venueIds.has(id)) conflicts.push({ collection: "organizations", id, reason: "orgId collides with a Venue venueId; owner resolution would be ambiguous" });
  const organizationTypes = new Map([...migratedOrganizations].map(([id, record]) => [id, record.organizationType]));
  for (const [id, record] of migratedOrganizations) {
    if (record.parentID && organizationTypes.get(record.parentID) !== "Association") conflicts.push({ collection: "organizations", id, reason: `parentID ${record.parentID} does not resolve to an Association Organization` });
  }

  const groupMap = new Map();
  const groupUpdates = [];
  for (const old of shootGroups) {
    const next = copy(old);
    if (Object.hasOwn(next, "ownerAssociationId")) {
      if (next.ownerAssociationId && next.ownerID && next.ownerID !== next.ownerAssociationId) conflicts.push({ collection: "shootGroups", id: next.groupId, reason: "ownerID conflicts with ownerAssociationId" });
      else if (!next.ownerID && next.ownerAssociationId) next.ownerID = next.ownerAssociationId;
      delete next.ownerAssociationId;
    }
    if (!next.ownerID) next.ownerID = resolveLegacyGroupOwner(next.groupId);
    if (!next.ownerID) conflicts.push({ collection: "shootGroups", id: next.groupId, reason: "ShootGroup owner is missing and no approved source-confirmed mapping exists" });
    else if (venueIds.has(next.ownerID) === orgIds.has(next.ownerID)) conflicts.push({ collection: "shootGroups", id: next.groupId, reason: `ownerID ${next.ownerID} must resolve to exactly one Venue or Organization` });
    if (next.ownerAssociationId !== old.ownerAssociationId || next.ownerID !== old.ownerID) groupUpdates.push({ before: old, after: next });
    groupMap.set(next.groupId, next);
  }

  const shootUpdates = [];
  for (const old of shoots) {
    const next = copy(old);
    if (Object.hasOwn(next, "associationId")) {
      if (next.associationId && next.orgId && next.orgId !== next.associationId) conflicts.push({ collection: "shoots", id: next.shootId, reason: "orgId conflicts with legacy associationId" });
      else if (!next.orgId && next.associationId) next.orgId = next.associationId;
      delete next.associationId;
    }
    if (next.group && Object.hasOwn(next.group, "ownerAssociationId")) {
      if (next.group.ownerAssociationId && next.group.ownerID && next.group.ownerID !== next.group.ownerAssociationId) conflicts.push({ collection: "shoots", id: next.shootId, reason: "Embedded group.ownerID conflicts with ownerAssociationId" });
      else if (!next.group.ownerID && next.group.ownerAssociationId) next.group.ownerID = next.group.ownerAssociationId;
      delete next.group.ownerAssociationId;
    }
    if (next.group?.groupId) {
      const canonicalGroup = groupMap.get(next.group.groupId);
      if (!canonicalGroup) conflicts.push({ collection: "shoots", id: next.shootId, reason: `ShootGroup ${next.group.groupId} does not exist` });
      else if (!next.group.ownerID) next.group.ownerID = canonicalGroup.ownerID;
      else if (next.group.ownerID !== canonicalGroup.ownerID) conflicts.push({ collection: "shoots", id: next.shootId, reason: `Embedded group.ownerID disagrees with ShootGroup ${next.group.groupId}` });
    }
    const hasVenue = typeof next.venueId === "string" && next.venueId.trim();
    const hasOrganization = typeof next.orgId === "string" && next.orgId.trim();
    if (hasVenue === hasOrganization) conflicts.push({ collection: "shoots", id: next.shootId, reason: "Shoot must have exactly one venueId or orgId organizer" });
    if (!isValidShootId(next.shootId, next)) conflicts.push({ collection: "shoots", id: next.shootId, reason: "Existing deterministic shootId does not match the migrated organizer identity" });
    if (hasVenue && !venueIds.has(next.venueId)) conflicts.push({ collection: "shoots", id: next.shootId, reason: `venueId ${next.venueId} does not resolve` });
    if (hasOrganization && !orgIds.has(next.orgId)) conflicts.push({ collection: "shoots", id: next.shootId, reason: `orgId ${next.orgId} does not resolve` });
    for (const associationId of next.sanctioningAssociationIds || []) {
      if (organizationTypes.get(associationId) !== "Association") conflicts.push({ collection: "shoots", id: next.shootId, reason: `Sanctioning orgId ${associationId} does not resolve to an Association Organization` });
    }
    if (JSON.stringify(old) !== JSON.stringify(next)) shootUpdates.push({ before: old, after: next });
  }

  for (const venue of venues) for (const associationId of venue.sanctioningAssociationIds || []) {
    if (organizationTypes.get(associationId) !== "Association") conflicts.push({ collection: "venues", id: venue.venueId, reason: `Sanctioning orgId ${associationId} does not resolve to an Association Organization` });
  }

  const summary = {
    associationsRead: associations.length,
    organizationsExisting: organizations.length,
    organizationsToInsert: organizationInserts.length,
    shootGroupsRead: shootGroups.length,
    shootGroupsToUpdate: groupUpdates.length,
    shootsRead: shoots.length,
    shootsToUpdate: shootUpdates.length,
    conflicts: conflicts.length,
  };
  return { database: "ASFinder-Dev", summary, organizationInserts, groupUpdates, shootUpdates, conflicts };
}

/** Build an optimistic, previewable rollback plan from the saved migration backup. */
export function buildOrganizationContractRollbackPlan({ backup, organizations = [], shoots = [], shootGroups = [] }) {
  const conflicts = [];
  const shootUpdates = [], groupUpdates = [], organizationDeletes = [];
  for (const collection of ["shootUpdates", "groupUpdates"]) {
    const records = collection === "shootUpdates" ? shoots : shootGroups;
    const key = collection === "shootUpdates" ? "shootId" : "groupId";
    const plan = collection === "shootUpdates" ? shootUpdates : groupUpdates;
    for (const item of backup?.[collection] || []) {
      const expectedId = item.after?.[key];
      const current = records.find(record => record[key] === expectedId);
      if (!current) { conflicts.push({ collection, id: expectedId, reason: "Updated record is missing; rollback requires review" }); continue; }
      const paths = changedPaths(item.before, item.after);
      const matches = expected => paths.every(path => JSON.stringify(getPath(current, path) ?? null) === JSON.stringify(getPath(expected, path) ?? null) && hasPath(current, path) === hasPath(expected, path));
      if (matches(item.before)) continue;
      if (!matches(item.after)) {
        const mismatch = paths.find(path => JSON.stringify(getPath(current, path) ?? null) !== JSON.stringify(getPath(item.after, path) ?? null) || hasPath(current, path) !== hasPath(item.after, path));
        conflicts.push({ collection, id: expectedId, reason: `Migrated field ${mismatch} changed since migration` });
        continue;
      }
      const restored = copy(current);
      for (const path of paths) {
        if (hasPath(item.before, path)) setPath(restored, path, getPath(item.before, path));
        else deletePath(restored, path);
      }
      plan.push({ before: current, after: restored, fields: paths });
    }
  }

  const seededOrgIds = new Set();
  for (const expected of backup?.insertedOrganizations || []) {
    const current = organizations.find(record => record.orgId === expected.orgId);
    if (!current) continue; // already rolled back
    if (!equivalent(current, expected)) { conflicts.push({ collection: "organizations", id: expected.orgId, reason: "Inserted Organization differs from its migration before-image" }); continue; }
    seededOrgIds.add(expected.orgId);
    organizationDeletes.push(current);
  }

  const reversedShootIds = new Set(shootUpdates.map(item => item.before.shootId));
  const reversedGroupIds = new Set(groupUpdates.map(item => item.before.groupId));
  const eventOrganizationIds = new Set(organizationDeletes.filter(record => record.organizationType === "Event Organization").map(record => record.orgId));
  for (const shoot of shoots) if (eventOrganizationIds.has(shoot.orgId) && !reversedShootIds.has(shoot.shootId)) {
    conflicts.push({ collection: "shoots", id: shoot.shootId, reason: `Shoot still references Event Organization ${shoot.orgId}` });
  }
  for (const group of shootGroups) if (eventOrganizationIds.has(group.ownerID) && !reversedGroupIds.has(group.groupId)) {
    conflicts.push({ collection: "shootGroups", id: group.groupId, reason: `ShootGroup still references Event Organization ${group.ownerID}` });
  }
  for (const organization of organizations) if (!seededOrgIds.has(organization.orgId) && eventOrganizationIds.has(organization.parentID)) {
    conflicts.push({ collection: "organizations", id: organization.orgId, reason: `Organization parentID still references a new Event Organization` });
  }

  return {
    database: "ASFinder-Dev",
    summary: { organizationsToDelete: organizationDeletes.length, shootGroupsToRestore: groupUpdates.length, shootsToRestore: shootUpdates.length, conflicts: conflicts.length },
    organizationDeletes,
    groupUpdates,
    shootUpdates,
    conflicts,
  };
}
