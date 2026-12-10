import test from "node:test";
import assert from "node:assert/strict";
import { applyRecords, getAsaDetailUrls, normalizeAsaDestinations } from "./ASA-Dest.mjs";
import { sourceAssociationShootId } from "../../insert-only.mjs";

const schedule = ({ title = "TRU BALL PRO/AM", city = "LONDON", state = "KY", start = "June 3rd - 5th, 2027", href = "/events/tru-ball-pro-am/" } = {}) => `
<html><body><section class="event-card">
  <h2>${title}</h2><p>${city}, ${state}</p><p>${start}</p>
  <a href="${href}">TOURNAMENT INFO</a>
</section></body></html>`;

const detail = ({ title = "TRU Ball Pro/Am", dates = "June 3rd - 5th, 2027", site = "Laurel County Fairgrounds", address = "2237 Barbourville Rd, London, KY, 40744", gps = "36.99, -84.08" } = {}) => `
<html><body><h1>${title}</h1>
<p>Event Date: ${dates}</p><p>Timezone: Eastern Standard Time</p>
<p>Location: ${site}</p><p>Address: ${address}</p><p>GPS Coordinates: ${gps}</p>
</body></html>`;

test("links a sponsor-branded calendar card to its official detail page by date and location", () => {
  const html = schedule();
  const urls = getAsaDetailUrls(html);
  assert.deepEqual(urls, ["https://asaarchery.com/events/tru-ball-pro-am/"]);
  const result = normalizeAsaDestinations(html, { detailPages: [{ url: urls[0], html: detail() }] });
  const record = result.records[0];
  assert.equal(record.status, "needs_review");
  assert.equal(record.normalizedCandidate.sname, "TRU Ball Pro/Am");
  assert.equal(record.normalizedCandidate.venueId, null);
  assert.equal(record.normalizedCandidate.orgId, null);
  assert.equal(record.normalizedCandidate.shootId, null);
  assert.ok(record.reasons.some(reason => reason.includes("do not explicitly identify an organizing Venue or Association")));
  assert.equal(record.normalizedCandidate.source.url, urls[0]);
  assert.equal(record.normalizedCandidate.source.externalId, null);
});

test("confirmed ASA Pro/Am program relationship drives Destination classification", () => {
  const { records } = normalizeAsaDestinations(schedule(), { detailPages: [{ url: "https://asaarchery.com/events/tru-ball-pro-am/", html: detail() }] });
  const candidate = records[0].normalizedCandidate;
  assert.deepEqual(candidate.group, { groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerID: "ASA" });
  assert.deepEqual(candidate.sanctioningAssociationIds, ["ASA"]);
  assert.equal(candidate.eventType, "destination");
  assert.equal(candidate.isDestination, true);
  assert.equal(candidate.durationDays, 3);
});

test("ASA physical event location remains independent while unsupported ASA headquarters Venue identity is omitted", () => {
  const { records } = normalizeAsaDestinations(schedule(), { detailPages: [{ url: "https://asaarchery.com/events/tru-ball-pro-am/", html: detail() }] });
  const candidate = records[0].normalizedCandidate;
  assert.equal(candidate.venueId, null);
  assert.equal(candidate.orgId, null);
  assert.equal(candidate.shootId, null);
  assert.equal(candidate.eventLocation.name, "Laurel County Fairgrounds");
  assert.equal(candidate.eventLocation.address, "2237 Barbourville Rd, London, KY, 40744");
  assert.equal(candidate.eventLocation.city, "London");
  assert.equal(candidate.eventLocation.state, "KY");
  assert.equal(candidate.eventLocation.lat, 36.99);
  assert.equal(candidate.eventLocation.lng, -84.08);
});

test("missing detail information retains summary data and sends candidate to review", () => {
  const url = "https://asaarchery.com/events/tru-ball-pro-am/";
  const { records } = normalizeAsaDestinations(schedule(), { detailPages: [{ url, html: "<html><body><h1>TRU Ball Pro/Am</h1></body></html>" }] });
  assert.equal(records[0].status, "needs_review");
  assert.equal(records[0].normalizedCandidate.eventLocation.city, "LONDON");
  assert.equal(records[0].normalizedCandidate.eventType, "destination");
});

test("conflicting detail dates are preferred but keep the candidate reviewable with both values reported", () => {
  const url = "https://asaarchery.com/events/tru-ball-pro-am/";
  const { records } = normalizeAsaDestinations(schedule(), { detailPages: [{ url, html: detail({ dates: "June 10th - 12th, 2027" }) }] });
  assert.equal(records[0].status, "needs_review");
  assert.equal(records[0].normalizedCandidate.date, "2027-06-10");
  assert.equal(records[0].normalizedCandidate.endDate, "2027-06-12");
  assert.equal(records[0].normalizedCandidate.eventLocation.name, "Laurel County Fairgrounds");
  assert.ok(records[0].reasons.some(reason => reason.includes("detail values were retained")));
  assert.equal(records[0].detailComparison.summary.date, "2027-06-03");
  assert.equal(records[0].detailComparison.detail.date, "2027-06-10");
  assert.equal(records[0].detailComparison.datesMatch, false);
  assert.equal(records[0].normalizedCandidate.isDestination, true);
});

test("failed detail request preserves summary candidate and records the failure", () => {
  const url = "https://asaarchery.com/events/tru-ball-pro-am/";
  const { records } = normalizeAsaDestinations(schedule(), { detailPages: [{ url, html: null, error: "offline fixture" }] });
  assert.equal(records[0].status, "needs_review");
  assert.ok(records[0].reasons.some(reason => reason.includes("offline fixture")));
  assert.equal(records[0].normalizedCandidate.eventLocation.city, "LONDON");
});

test("incomplete dates still classify before review and preserve destination relationship", () => {
  const html = `<body><h2>TRU BALL PRO/AM</h2><p>LONDON, KY</p><p>June 3rd, 2027</p></body>`;
  const { records } = normalizeAsaDestinations(html);
  const candidate = records[0].normalizedCandidate;
  assert.equal(records[0].status, "needs_review");
  assert.equal(candidate.eventType, "destination");
  assert.equal(candidate.isDestination, true);
  assert.equal(candidate.durationDays, null);
});

test("candidates without a confirmed organizer stay in review and do not create an ASA Venue", async () => {
  const url = "https://asaarchery.com/events/tru-ball-pro-am/";
  const candidate = normalizeAsaDestinations(schedule(), { detailPages: [{ url, html: detail() }] }).records[0].normalizedCandidate;
  let inserted = 0;
  const calls = [];
  const collections = {
    organizations: { findOne: async query => { calls.push(["organizations", query]); return { orgId: "ASA", organizationType: "Association", isClaimed: false }; } },
    shootGroups: { findOne: async query => { calls.push(["shootGroups", query]); return { groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerID: "ASA" }; } },
    venues: { findOne: async query => { calls.push(["venues", query]); return null; } },
  };
  const database = { collection: name => collections[name] };
  const review = [];
  const records = [candidate];
  const written = await applyRecords(records, review, { database, Shoot: {}, insert: async () => { inserted++; return { inserted: true }; } });
  assert.equal(written, 0);
  assert.equal(inserted, 0);
  assert.equal(records.length, 0);
  assert.equal(review.length, 1);
  assert.ok(review[0].reasons.some(reason => reason.includes("exactly one source-confirmed")));
  assert.equal(calls.some(([collection]) => collection === "venues"), false);
});

test("association organizer lookup uses canonical ASA orgId when the source supplies that relationship", async () => {
  const url = "https://asaarchery.com/events/tru-ball-pro-am/";
  const candidate = normalizeAsaDestinations(schedule(), { detailPages: [{ url, html: detail() }] }).records[0].normalizedCandidate;
  candidate.orgId = "ASA";
  candidate.shootId = sourceAssociationShootId(candidate.sname, candidate.date, candidate.orgId);
  let inserted = 0;
  const lookups = [];
  const collections = {
    organizations: { findOne: async query => { lookups.push(query); return { orgId: "ASA", organizationType: "Association", isClaimed: false }; } },
    shootGroups: { findOne: async () => ({ groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerID: "ASA" }) },
    venues: { findOne: async () => null },
  };
  const database = { collection: name => collections[name] };
  const review = [];
  const written = await applyRecords([candidate], review, { database, Shoot: {}, insert: async () => { inserted++; return { inserted: true }; } });
  assert.equal(written, 1);
  assert.equal(inserted, 1);
  assert.ok(lookups.some(query => query.orgId === "ASA"));
  assert.equal(review.length, 0);
});

const auditedAsaSchedule = [
  { title: "PRO/AM", dateText: "February 25th - 27th, 2027", href: "/events/hoyt-easton-pro-am/", city: "FOLEY", state: "AL", detailTitle: "Hoyt / Easton Pro/AM", detailDates: "February 25th - 27th, 2027", site: "Graham Creek Interpretive Center", address: "23030 Wolf Bay Dr, Foley, AL, 36535" },
  { title: "SHIBUYA PRO/AM", dateText: "March 18th - 20th, 2027", href: "/events/shibuya-pro-am/", city: "RUSSEL COUNTY", state: "AL", detailTitle: "Shibuya Pro/Am", detailDates: "March 18th - 20th, 2027", site: "Uchee Creek Campground Activity Center", address: "7 Uchee Creek Rd, Fort Mitchell, AL, 36856" },
  { title: "PRO/AM", dateText: "Apr 22nd - 24th, 2027", href: "/events/pro-am/", city: "CAMP MINDEN", state: "LA", detailTitle: "LA Pro/Am", detailDates: "April 22nd - 24th, 2027", site: "Camp Minden Training Site", address: "Burma Rd, Minden, LA, 71055", gps: "32.57896569828105, -93.39853426378698" },
  { title: "TRU BALL PRO/AM", dateText: "June 3rd - 5th, 2027", href: "/events/tru-ball-pro-am/", city: "LONDON", state: "KY", detailTitle: "TRU Ball Pro/Am", detailDates: "June 3rd - 5th, 2027", site: "Laurel County Fairgrounds", address: "2237 Barbourville Rd, Hwy 229, London, KY, 40744" },
  { title: "MATHEWS ARCHERY PRO/AM", dateText: "June 24th - 26th, 2027", href: "/events/mathews-archery-pro-am/", city: "CHATTANOOGA", state: "TN", detailTitle: "Mathews Archery Pro/Am", detailDates: "June 24th - 26th, 2027", site: "McDonald Farm", address: "16705 Coulterville Road, Sale Creek, TN, 37373", gps: "35.42557992343236, -85.09400538465658" },
  { title: "DELTA MCKENZIE ASA CLASSIC", dateText: "July 29th - 30th, 2027", href: "/events/delta-mckenzie-classic/", city: "CULLMAN", state: "AL", detailTitle: "Delta McKenzie Classic", detailDates: "July 29th - 31st, 2027", site: "St. Bernard Abbey", address: "1600 St. Bernard Dr, SE, Cullman, AL, 35055" },
];

function sixEventSchedule() {
  return "<html><body>" + auditedAsaSchedule.map(event =>
    "<section><h2>" + event.title + "</h2><p>" + event.city + ", " + event.state + "</p><p>" + event.dateText + "</p><a href=\"" + event.href + "\">TOURNAMENT INFO</a></section>"
  ).join("") + "</body></html>";
}

function sixEventDetails() {
  return auditedAsaSchedule.map(event => ({
    url: "https://asaarchery.com" + event.href,
    html: "<html><body><h1>" + event.detailTitle + "</h1><p>Event Date: " + event.detailDates + "</p>"
      + "<p>Timezone: Central Standard Time</p><p>Location: " + event.site + "</p><p>Address: " + event.address + "</p>"
      + (event.gps ? "<p>GPS Coordinates: " + event.gps + "</p>" : "") + "</body></html>",
  }));
}

test("the six official ASA schedule records retain event sites and flag the Delta date conflict", () => {
  const { records } = normalizeAsaDestinations(sixEventSchedule(), { detailPages: sixEventDetails() });
  assert.equal(records.length, 6);
  assert.equal(records.filter(record => record.status === "valid").length, 0);
  assert.equal(records.filter(record => record.status === "needs_review").length, 6);
  for (let index = 0; index < auditedAsaSchedule.length; index++) {
    const event = auditedAsaSchedule[index];
    const record = records[index];
    const candidate = record.normalizedCandidate;
    assert.equal(record.detailUrl, "https://asaarchery.com" + event.href);
    assert.equal(candidate.source.url, record.detailUrl);
    assert.equal(candidate.source.externalId, null);
    assert.equal(candidate.group.groupId, "asa-pro-am");
    assert.equal(candidate.group.ownerID, "ASA");
    assert.deepEqual(candidate.sanctioningAssociationIds, ["ASA"]);
    assert.equal(candidate.eventType, "destination");
    assert.equal(candidate.isDestination, true);
    assert.equal(candidate.venueId, null);
    assert.equal(candidate.orgId, null);
    assert.equal(candidate.shootId, null);
    assert.equal(candidate.eventLocation.name, event.site);
    assert.ok(candidate.eventLocation.address);
    if (event.gps) assert.ok(Number.isFinite(candidate.eventLocation.lat) && Number.isFinite(candidate.eventLocation.lng));
    else assert.equal(candidate.eventLocation.lat, null);
  }
  const delta = records.at(-1);
  assert.equal(delta.normalizedCandidate.date, "2027-07-29");
  assert.equal(delta.normalizedCandidate.endDate, "2027-07-31");
  assert.equal(delta.detailComparison.detail.endDate, "2027-07-31");
  assert.ok(delta.reasons.some(reason => reason.includes("dates conflict")));
});
