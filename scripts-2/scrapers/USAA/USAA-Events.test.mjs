import test from "node:test";
import assert from "node:assert/strict";
import { normalizeUsaaPages } from "./USAA-Events.mjs";

function page({ title, level = "Local", start = "01/09/2027", end = "01/09/2027", address = "", programText = "" }) {
  const sourceUrl = `https://www.usarchery.org/events/${encodeURIComponent(title.toLowerCase().replaceAll(" ", "-"))}`;
  const details = [
    `<h1>${title}</h1>`,
    address ? `<div>Address: ${address}</div>` : "",
    "<div>Hosted by: Example Archery Club</div>",
    programText ? `<div>${programText}</div>` : "",
  ].join(" ");
  return { sourceUrl, raw: { title, startDate: start, endDate: end, level, state: "CO" }, html: `<body>${details}</body>` };
}

test("confirmed State level classifies title without State keywords", () => {
  const { candidates } = normalizeUsaaPages([page({ title: "Arizona JOAD Indoor", level: "State" })]);
  assert.equal(candidates[0].normalizedCandidate.eventType, "state");
  assert.equal(candidates[0].normalizedCandidate.isDestination, false);
});

test("State-level JOAD events classify as State", () => {
  const { candidates } = normalizeUsaaPages([page({ title: "Colorado JOAD Indoor Championship", level: "State" })]);
  assert.equal(candidates[0].normalizedCandidate.eventType, "state");
});

test("National level alone does not make an event a Destination", () => {
  const { candidates } = normalizeUsaaPages([page({ title: "Annual Club Tournament", level: "National" })]);
  assert.equal(candidates[0].normalizedCandidate.eventType, "local");
  assert.equal(candidates[0].normalizedCandidate.isDestination, false);
});

test("unverified USAT title retains State classification and requests Destination review", () => {
  const { candidates } = normalizeUsaaPages([page({ title: "USA Archery USAT", level: "State" })]);
  assert.equal(candidates[0].normalizedCandidate.eventType, "state");
  assert.equal(candidates[0].normalizedCandidate.isDestination, false);
  assert.deepEqual(candidates[0].normalizedCandidate.classificationReviewFlags, ["destination_identity_unverified"]);
});

test("official event detail with stable source ID and explicit USAT program evidence classifies Destination", () => {
  const { candidates } = normalizeUsaaPages([page({
    title: "National Tournament",
    level: "National",
    programText: "USA Archery USAT Qualifier Series",
  })]);
  const candidate = candidates[0].normalizedCandidate;
  assert.equal(candidate.eventType, "destination");
  assert.equal(candidate.isDestination, true);
  assert.equal(candidate.classificationEvidence.officialEventDetail.identityId, "usa-archery-usat-qualifier-series");
  assert.equal(candidate.classificationEvidence.officialEventDetail.officialEventId, candidate.source.externalId);
});

test("incomplete review candidates are classified and retain evidence for reviewed revalidation", () => {
  const { reviewRecords } = normalizeUsaaPages([page({ title: "JOAD Qualifier", level: "State", start: "not a date" })]);
  const candidate = reviewRecords[0].normalizedCandidate;
  assert.equal(candidate.eventType, "state");
  assert.equal(candidate.isDestination, false);
  assert.equal(candidate.durationDays, null);
  assert.equal(candidate.classificationEvidence.eventLevel, "State");
});

test("physical event site remains separate from organizing Venue", () => {
  const { candidates } = normalizeUsaaPages([page({
    title: "Club Shoot",
    address: "Okieland Archery Range, 325 Opportunity Drive, Norman, Oklahoma, US, 73071",
  })]);
  const record = candidates[0];
  assert.equal(record.hostName, "Example Archery Club");
  assert.equal(record.venueCandidate, null);
  assert.equal(record.normalizedCandidate.venueId, null);
  assert.equal(record.normalizedCandidate.eventLocation.name, "Okieland Archery Range");
  assert.equal(record.normalizedCandidate.eventLocation.address, "325 Opportunity Drive, Norman, Oklahoma, US, 73071");
});

test("explicit site names are separated from street addresses including hyphenated street numbers", () => {
  const { candidates } = normalizeUsaaPages([page({
    title: "Lancaster Archery Winter Warm Up",
    address: "Lancaster Archery Supply, 2195-A Old Philadelphia Pike, Lancaster, Pennsylvania, United States of America, 17602",
  })]);
  assert.equal(candidates[0].normalizedCandidate.eventLocation.name, "Lancaster Archery Supply");
  assert.equal(candidates[0].normalizedCandidate.eventLocation.address, "2195-A Old Philadelphia Pike, Lancaster, Pennsylvania, United States of America, 17602");
  assert.equal(candidates[0].normalizedCandidate.venueId, null);
});

test("street address is not used as the physical site name", () => {
  const { candidates } = normalizeUsaaPages([page({
    title: "Club Shoot",
    address: "9516 Jefferson Ave, Newport News, VA 23601",
  })]);
  assert.equal(candidates[0].normalizedCandidate.eventLocation.name, null);
  assert.equal(candidates[0].normalizedCandidate.eventLocation.address, "9516 Jefferson Ave, Newport News, VA 23601");
});
