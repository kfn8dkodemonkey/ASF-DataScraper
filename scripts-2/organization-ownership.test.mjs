import test from "node:test";
import assert from "node:assert/strict";
import { insertOnly, insertOnlyCollection } from "./insert-only.mjs";
import { processShootCandidate } from "./shoot-processing.mjs";

const org = (overrides = {}) => ({
  orgId: "TAC", orgName: "Total Archery Challenge", organizationType: "Event Organization",
  acronym: "TAC", websiteUrl: "https://totalarcherychallenge.com/", isClaimed: false, accOwner: "",
  parentID: null, inheritsRulesFromParent: false, rulesUrl: null, source: { name: "Official", url: "https://totalarcherychallenge.com/" },
  ...overrides,
});

function organizationCollection(initial = null, { beforeUpdate } = {}) {
  let stored = initial ? structuredClone(initial) : null;
  const calls = { insert: [], update: [] };
  return {
    s: { db: { collection: name => ({ findOne: async () => null, find: () => ({ toArray: async () => [] }) }) } },
    findOne: async filter => stored?.orgId === filter.orgId ? structuredClone(stored) : null,
    insertOne: async candidate => { calls.insert.push(structuredClone(candidate)); if (stored) { const error = new Error("duplicate"); error.code = 11000; throw error; } stored = structuredClone(candidate); },
    updateOne: async (filter, update) => {
      calls.update.push({ filter: structuredClone(filter), update: structuredClone(update) });
      if (beforeUpdate) stored = beforeUpdate(stored);
      if (stored?.orgId !== filter.orgId || stored?.isClaimed !== filter.isClaimed) return { matchedCount: 0, modifiedCount: 0 };
      for (const [path, value] of Object.entries(update.$set)) {
        const parts = path.split(".");
        let target = stored;
        while (parts.length > 1) target = target[parts.shift()] ??= {};
        target[parts[0]] = structuredClone(value);
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    get stored() { return structuredClone(stored); }, calls,
  };
}

test("new Organizations are inserted as unclaimed source records", async () => {
  const collection = organizationCollection();
  const result = await insertOnlyCollection(collection, { orgId: "TAC" }, org(), "Organization");
  assert.equal(result.status, "inserted");
  assert.equal(collection.stored.isClaimed, false);
  assert.equal(collection.calls.insert.length, 1);
});

test("unclaimed Organizations update valid provided fields while preserving absent data and ownership", async () => {
  const existing = org({ contact: { email: "keep@example.org" }, membership: "https://old.example.org/membership" });
  const collection = organizationCollection(existing);
  const result = await insertOnlyCollection(collection, { orgId: "TAC" }, org({ orgName: "Updated TAC", contact: { phone: "555-0100" }, membership: "" }), "Organization");
  assert.equal(result.status, "updated");
  assert.equal(collection.stored.orgName, "Updated TAC");
  assert.deepEqual(collection.stored.contact, { email: "keep@example.org", phone: "555-0100" });
  assert.equal(collection.stored.membership, "https://old.example.org/membership");
  assert.equal(collection.stored.orgId, "TAC");
  assert.equal(collection.stored.organizationType, "Event Organization");
  assert.equal(collection.stored.isClaimed, false);
  assert.equal(collection.stored.accOwner, "");
  assert.deepEqual(collection.calls.update[0].filter, { orgId: "TAC", isClaimed: false });
});

test("claimed Organizations are not changed", async () => {
  const collection = organizationCollection(org({ isClaimed: true }));
  const result = await insertOnlyCollection(collection, { orgId: "TAC" }, org({ orgName: "Scraped name" }), "Organization");
  assert.equal(result.status, "skipped");
  assert.equal(collection.stored.orgName, "Total Archery Challenge");
  assert.equal(collection.calls.update.length, 0);
});

test("claiming between lookup and update is protected by the database isClaimed:false predicate", async () => {
  const collection = organizationCollection(org(), { beforeUpdate: current => ({ ...current, isClaimed: true }) });
  const result = await insertOnlyCollection(collection, { orgId: "TAC" }, org({ orgName: "Scraped name" }), "Organization");
  assert.equal(result.status, "skipped");
  assert.deepEqual(collection.calls.update[0].filter, { orgId: "TAC", isClaimed: false });
  assert.equal(collection.stored.orgName, "Total Archery Challenge");
});

function ownerDb({ venue = null, organization = null } = {}) {
  return { collection: name => ({ findOne: async query => name === "venues" ? (venue?.venueId === query.venueId ? venue : null) : (organization?.orgId === query.orgId ? organization : null) }) };
}
function groupCollection(db, existing = null) {
  const calls = { insert: [], update: [] };
  return {
    s: { db },
    findOne: async filter => existing?.groupId === filter.groupId ? structuredClone(existing) : null,
    insertOne: async record => calls.insert.push(structuredClone(record)),
    updateOne: async (filter, update) => { calls.update.push({ filter, update }); return { matchedCount: 1, modifiedCount: 1 }; },
    calls,
  };
}
const group = ownerID => ({ groupId: "test-group", groupName: "Test Program", ownerID, source: { name: "official" } });

test("ShootGroups resolve a Venue owner or either Organization type without adding an owner type", async () => {
  const venue = { venueId: "clubdenverco", isClaimed: false };
  const venueCollection = groupCollection(ownerDb({ venue }));
  assert.equal((await insertOnlyCollection(venueCollection, { groupId: "test-group" }, group(venue.venueId), "ShootGroup")).status, "inserted");
  assert.equal("ownerType" in venueCollection.calls.insert[0], false);

  const organization = org();
  const organizationCollection = groupCollection(ownerDb({ organization }));
  assert.equal((await insertOnlyCollection(organizationCollection, { groupId: "test-group" }, group(organization.orgId), "ShootGroup")).status, "inserted");
});

test("claimed, unresolved, or ambiguous ShootGroup owners prevent persistence", async () => {
  for (const db of [
    ownerDb({ organization: org({ isClaimed: true }) }),
    ownerDb(),
    ownerDb({ venue: { venueId: "TAC", isClaimed: false }, organization: org() }),
  ]) {
    const collection = groupCollection(db);
    const result = await insertOnlyCollection(collection, { groupId: "test-group" }, group("TAC"), "ShootGroup");
    assert.ok(result.skipped || result.needsReview);
    assert.equal(collection.calls.insert.length, 0);
  }
});

test("claimed owner protects existing ShootGroup maintenance", async () => {
  const current = group("TAC");
  const collection = groupCollection(ownerDb({ organization: org({ isClaimed: true }) }), current);
  const result = await insertOnlyCollection(collection, { groupId: current.groupId }, { ...current, groupName: "Changed" }, "ShootGroup");
  assert.equal(result.status, "skipped");
  assert.equal(collection.calls.update.length, 0);
});

test("sanctioning references reject Event Organizations while an Event Organization may still organize a Shoot", async () => {
  const eventOrganization = org();
  const venue = { venueId: "rangecityca", vname: "Range", location: { city: "City", state: "CA" }, isClaimed: false };
  const db = { collection: name => ({
    findOne: async query => name === "organizations" && query.orgId === "TAC" ? eventOrganization : name === "venues" && query.venueId === venue.venueId ? venue : null,
    find: () => ({ toArray: async () => [{ orgId: "TAC", organizationType: "Event Organization" }] }),
  }) };
  const Model = { db, find: () => ({ lean: async () => [] }), create: async () => { Model.created = true; } };
  const candidate = processShootCandidate({
    sname: "TAC Hosted Event", date: "2027-05-01", venueId: null, orgId: "TAC", shootId: undefined,
    eventLocation: null, isVerified: false, isLeague: false, sanctioningAssociationIds: ["TAC"], group: null,
  }).candidate;
  const result = await insertOnly(Model, { shootId: candidate.shootId }, candidate, "Shoot");
  assert.equal(result.needsReview, true);
  assert.equal(Model.created, undefined);
});
