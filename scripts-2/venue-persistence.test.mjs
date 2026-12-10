import test from "node:test";
import assert from "node:assert/strict";
import { insertOnlyCollection } from "./insert-only.mjs";

const venue = (overrides = {}) => ({
  venueId: "archeryclubdenverco",
  vname: "Archery Club",
  isClaimed: false,
  accOwner: "Scraped contact",
  venueType: "Club",
  location: { address: "1 Main St", city: "Denver", state: "CO", zip: "80202", lat: 39.7392, lng: -104.9903 },
  contact: { phone: "555-0100", email: "club@example.org", website: "https://club.example.org", socials: [] },
  sanctioningAssociationIds: ["NFAA"],
  rangeType: ["Indoor"],
  amenities: [],
  source: { name: "Official directory", url: "https://example.org/clubs", externalId: "club-1" },
  ...overrides,
});

function mockCollection(initial = null, { beforeUpdate } = {}) {
  let stored = initial ? structuredClone(initial) : null;
  const calls = { findOne: [], insertOne: [], updateOne: [] };
  const collection = {
    s: { db: { collection: () => ({ find: () => ({ toArray: async () => [{ orgId: "NFAA", organizationType: "Association" }] }) }) } },
    async findOne(filter) { calls.findOne.push(structuredClone(filter)); return stored ? structuredClone(stored) : null; },
    async insertOne(record) {
      calls.insertOne.push(structuredClone(record));
      if (stored) { const error = new Error("duplicate"); error.code = 11000; throw error; }
      stored = structuredClone(record);
      return { acknowledged: true };
    },
    async updateOne(filter, update) {
      calls.updateOne.push({ filter: structuredClone(filter), update: structuredClone(update) });
      if (beforeUpdate) stored = beforeUpdate(stored);
      if (!stored || stored.venueId !== filter.venueId || stored.isClaimed !== filter.isClaimed) return { matchedCount: 0, modifiedCount: 0 };
      for (const [path, value] of Object.entries(update.$set)) {
        const parts = path.split(".");
        let target = stored;
        while (parts.length > 1) target = target[parts.shift()] ??= {};
        target[parts[0]] = structuredClone(value);
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    get stored() { return structuredClone(stored); },
    calls,
  };
  return collection;
}

test("Venue persistence inserts new records with isClaimed false", async () => {
  const collection = mockCollection();
  const result = await insertOnlyCollection(collection, { venueId: "archeryclubdenverco" }, venue(), "Venue");
  assert.equal(result.status, "inserted");
  assert.equal(collection.stored.isClaimed, false);
  assert.equal(collection.calls.insertOne.length, 1);
});

test("Venue preview mode returns a preview result without database writes", async () => {
  const collection = mockCollection();
  const result = await insertOnlyCollection(collection, { venueId: "archeryclubdenverco" }, venue(), "Venue", { apply: false });
  assert.equal(result.status, "preview");
  assert.equal(collection.calls.findOne.length, 0);
  assert.equal(collection.calls.insertOne.length, 0);
  assert.equal(collection.calls.updateOne.length, 0);
});

test("existing unclaimed Venues receive valid source updates while retaining omitted fields and ownership", async () => {
  const existing = venue({ contact: { phone: "old", email: "keep@example.org", website: null, socials: [] }, location: { address: "1 Main St", city: "Denver", state: "CO", zip: "80202", lat: 39.7392, lng: -104.9903 } });
  const collection = mockCollection(existing);
  const result = await insertOnlyCollection(collection, { venueId: existing.venueId }, venue({
    contact: { phone: "555-0199", email: null, website: "https://updated.example.org", socials: [] },
    accOwner: "Different scraped contact",
    location: { phone: undefined, city: "Denver", state: "CO", lat: 39.7392, lng: -104.9903 },
  }), "Venue");
  assert.equal(result.status, "updated");
  assert.equal(collection.stored.venueId, existing.venueId);
  assert.equal(collection.stored.isClaimed, false);
  assert.equal(collection.stored.accOwner, "Scraped contact");
  assert.equal(collection.stored.contact.phone, "555-0199");
  assert.equal(collection.stored.contact.email, "keep@example.org");
  assert.equal(collection.stored.contact.website, "https://updated.example.org");
  assert.equal(collection.stored.location.address, "1 Main St");
  assert.deepEqual(collection.calls.updateOne[0].filter, { venueId: existing.venueId, isClaimed: false });
});

test("claimed Venues are skipped without mutation", async () => {
  const existing = venue({ isClaimed: true });
  const collection = mockCollection(existing);
  const result = await insertOnlyCollection(collection, { venueId: existing.venueId }, venue({ contact: { phone: "555-0199", email: "club@example.org", website: "https://club.example.org", socials: [] } }), "Venue");
  assert.equal(result.status, "skipped");
  assert.equal(collection.calls.updateOne.length, 0);
  assert.equal(collection.stored.vname, "Archery Club");
});

test("claiming between lookup and update is protected by the atomic isClaimed:false predicate", async () => {
  const existing = venue();
  const collection = mockCollection(existing, { beforeUpdate: record => ({ ...record, isClaimed: true }) });
  const result = await insertOnlyCollection(collection, { venueId: existing.venueId }, venue({ contact: { phone: "555-0199", email: "club@example.org", website: "https://club.example.org", socials: [] } }), "Venue");
  assert.equal(result.status, "skipped");
  assert.deepEqual(collection.calls.updateOne[0].filter, { venueId: existing.venueId, isClaimed: false });
  assert.equal(collection.stored.vname, "Archery Club");
});

test("repeated imports update once and then skip identical source data", async () => {
  const collection = mockCollection();
  const filter = { venueId: "archeryclubdenverco" };
  assert.equal((await insertOnlyCollection(collection, filter, venue(), "Venue")).status, "inserted");
  assert.equal((await insertOnlyCollection(collection, filter, venue({ contact: { phone: "555-0111", email: "club@example.org", website: "https://club.example.org", socials: [] } }), "Venue")).status, "updated");
  assert.equal((await insertOnlyCollection(collection, filter, venue({ contact: { phone: "555-0111", email: "club@example.org", website: "https://club.example.org", socials: [] } }), "Venue")).status, "skipped");
  assert.equal(collection.calls.insertOne.length, 1);
});
