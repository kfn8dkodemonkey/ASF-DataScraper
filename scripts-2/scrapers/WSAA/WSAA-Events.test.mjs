import test from "node:test";
import assert from "node:assert/strict";
import { extractEventLinks, nonShootReason, normalizeWsaaSchedule, parseWsaaEventDetail } from "./WSAA-Events.mjs";

const detailHtml = ({ title = "WSAA 3D Championship 2026", start = "08/15/2026", end = "08/16/2026", site = "WCW Shooting Sports", description = "WSAA 3D Championship 15-16 August 2026 at WCW Shooting Sports", address = "1031 228th SW, Bothell, WA 98021" } = {}) => `
<html><body>
  <h1>Washington state archery association</h1><h1>${title}</h1>
  <li id="FunctionalBlock1_ctl00_eventPageViewBase_ctl00_ctl00_eventInfoBox_startLi">Start ${start}</li>
  <li id="FunctionalBlock1_ctl00_eventPageViewBase_ctl00_ctl00_eventInfoBox_endLi">End ${end}</li>
  <li id="FunctionalBlock1_ctl00_eventPageViewBase_ctl00_ctl00_eventInfoBox_locationLi">  Location ${site}</li>
  <div class="boxBodyContentOuterContainer"><p>${description}</p><p>${address}</p></div>
</body></html>`;

test("parses official Washington WSAA event detail identity, dates, physical site, and address", () => {
  const detail = parseWsaaEventDetail(detailHtml(), "https://www.washingtonstatearchery.com/event-6719561");
  assert.equal(detail.id, "6719561");
  assert.equal(detail.title, "WSAA 3D Championship 2026");
  assert.equal(detail.date, "2026-08-15");
  assert.equal(detail.endDate, "2026-08-16");
  assert.equal(detail.locationName, "WCW Shooting Sports");
  assert.deepEqual(detail.address, { address: "1031 228th SW", city: "Bothell", state: "WA", zip: "98021" });
  assert.equal(detail.officialChampionship, true);
  assert.equal(detail.organizerAssociationName, "Washington State Archery Association");
});

test("normalizes the embedded event-location fallback without retaining its label", () => {
  const html = `<html><body><h1>WSAA Field Championship</h1><script>const event = { location: 'Location Darrington Archers' };</script></body></html>`;
  assert.equal(parseWsaaEventDetail(html, "https://www.washingtonstatearchery.com/event-6694337").locationName, "Darrington Archers");
});

test("separates a catalog location name from source-confirmed city and state", () => {
  const parsed = parseWsaaEventDetail(detailHtml({ site: "KBH Archers, Belfair, WA", address: "" }), "https://www.washingtonstatearchery.com/event-6549272");
  assert.deepEqual(parsed.physicalLocation, { name: "KBH Archers", address: null, city: "Belfair", state: "WA", zip: null });
});

test("accepts only exact Washington event-detail links and ignores registration or attendee routes", () => {
  const links = extractEventLinks(`
    <a href="/event-6719561">WSAA 3D Championship</a>
    <a href="https://www.washingtonstatearchery.com/event-6719561/Registration">Register</a>
    <a href="/event-6719561/Attendees">Attendees</a>
    <a href="https://wyoming-archery.org/event-123">Wrong association</a>`);
  assert.deepEqual(links, [{ id: "6719561", url: "https://www.washingtonstatearchery.com/event-6719561", label: "WSAA 3D Championship" }]);
});

test("calendar entries and distributed league pages are not treated as individual Shoot occurrences", () => {
  assert.match(nonShootReason({ title: "WSAA Calendar 2027" }), /not a Shoot occurrence/);
  assert.match(nonShootReason({ title: "WSAA Convention 2026" }), /administrative or social/);
  assert.match(nonShootReason({ title: "WSAA Indoor League 2026", detailText: "Scores are recorded at each local range" }), /Distributed league/);
  assert.equal(nonShootReason({ title: "WSAA 3D Championship 2026", detailText: "At a physical venue" }), null);
});

test("expired official championships retain source evidence and state classification but are not importable", () => {
  const page = { url: "https://www.washingtonstatearchery.com/event-6719561", html: detailHtml() };
  const result = normalizeWsaaSchedule([page], { now: new Date("2026-11-13T00:00:00.000Z") });
  assert.equal(result.shootPagesScanned, 1);
  assert.equal(result.reviewRecords.length, 0);
  assert.equal(result.discardedRecords.length, 1);
  assert.deepEqual(result.discardedRecords[0].reasons, ["Event has ended"]);
  assert.equal(result.discardedRecords[0].normalizedCandidate.eventType, "state");
  assert.equal(result.discardedRecords[0].normalizedCandidate.isDestination, false);
  assert.equal(result.discardedRecords[0].normalizedCandidate.associationId, undefined);
  assert.equal(result.discardedRecords[0].organizerEvidence, "Washington State Archery Association");
});

test("active WSAA events stay in review when the confirmed organizer lacks a catalog record", () => {
  const page = { url: "https://www.washingtonstatearchery.com/event-6719561", html: detailHtml({ start: "12/15/2026", end: "12/16/2026" }) };
  const result = normalizeWsaaSchedule([page], { now: new Date("2026-11-13T00:00:00.000Z") });
  assert.equal(result.reviewRecords.length, 1);
  const record = result.reviewRecords[0];
  assert.match(record.reasons.join(" "), /no matching canonical Association record/);
  assert.equal(record.normalizedCandidate.venueId, null);
  assert.equal(record.normalizedCandidate.associationId, undefined);
  assert.equal(record.normalizedCandidate.shootId, null);
  assert.equal(record.normalizedCandidate.eventLocation.name, "WCW Shooting Sports");
  assert.equal(record.normalizedCandidate.eventType, "state");
});

test("records login-restricted linked details as access limitations, not missing source titles", () => {
  const result = normalizeWsaaSchedule([{
    url: "https://www.washingtonstatearchery.com/event-6445782",
    detail: { id: "6445782", title: null, date: null, endDate: null, locationName: null, address: null, detailText: "", childEventLinks: [], fetchError: "Linked event detail requires authorization" },
    linkLabel: "Wa-Ku-Wa Archers",
    discoveredFrom: "6421112",
  }], { now: new Date("2026-11-13T00:00:00.000Z") });
  assert.equal(result.discardedRecords[0].raw.fetchStatus, "authorization-required");
  assert.equal(result.discardedRecords[0].raw.linkLabel, "Wa-Ku-Wa Archers");
  assert.equal(result.discardedRecords[0].raw.parentEventId, "6421112");
  assert.match(result.discardedRecords[0].reasons[0], /requires authorization/);
});
