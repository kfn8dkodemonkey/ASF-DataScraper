import test from "node:test";
import assert from "node:assert/strict";
import { classifyEvent, DESTINATION_ALLOWLIST, inclusiveDurationDays } from "./event-classifier.mjs";

const event = (overrides = {}) => ({ sname: "Ordinary Shoot", date: "2027-01-01", ...overrides });
const asaGroup = { groupId: "asa-pro-am", groupName: "ASA Pro/Am", groupType: "ASA Pro/Am", ownerAssociationId: "ASA" };

function allowlistedCandidate(identityId, { title, sourceId = "event-2027", url } = {}) {
  const entry = DESTINATION_ALLOWLIST.find(item => item.identityId === identityId);
  const officialSourceUrl = url || `${entry.officialSourceUrl.replace(/\/$/, "")}/event-detail/${sourceId}`;
  const sname = title || entry.tournamentName;
  return {
    candidate: event({
      sname,
      source: { name: entry.officialOrganizer, externalId: sourceId, url: officialSourceUrl, relatedUrls: [] },
    }),
    evidence: {
      destinationIdentity: {
        identityId,
        officialDetailVerified: true,
        officialEventId: sourceId,
        officialSourceUrl,
        ...(entry.programLabel ? { officialProgramLabel: entry.programLabel } : {}),
      },
    },
  };
}

test("classifies local, state, and regional when supported; Local is the fallback", () => {
  assert.equal(classifyEvent(event()).eventType, "local");
  assert.equal(classifyEvent(event({ sname: "Spring Sectional" })).eventType, "regional");
  assert.equal(classifyEvent(event({ sname: "NFAA Indoor Sectionals & National Series 2027" })).eventType, "regional");
  assert.equal(classifyEvent(event({ sname: "State Sectionals" })).eventType, "regional");
  assert.equal(classifyEvent(event({ sname: "State Indoor" })).eventType, "state");
  assert.equal(classifyEvent(event(), { eventLevel: "State" }).eventType, "state");
});

test("duration is inclusive and informational only", () => {
  assert.equal(inclusiveDurationDays("2027-01-01", "2027-01-03"), 3);
  assert.equal(inclusiveDurationDays("2027-01-01"), 1);
  assert.equal(inclusiveDurationDays("2027-01-03", "2027-01-01"), null);
  assert.equal(classifyEvent(event({ endDate: "2027-01-10" }), { entryFeeMin: 250 }).eventType, "local");
  assert.equal(classifyEvent(event({ endDate: "2027-01-10" }), { eventSiteType: "Resort", eventSiteTypeConfirmed: true }).eventType, "local");
  assert.equal(classifyEvent(event({ endDate: "2027-01-10" })).durationDays, 10);
});

test("canonical Destination group relationships qualify only with recognized group identity", () => {
  for (const group of [
    { groupId: "tac", groupName: "TAC", groupType: "TAC", ownerAssociationId: null },
    asaGroup,
    { groupId: "ibo-triple-crown", groupName: "IBO Triple Crown", groupType: "IBO Triple Crown", ownerAssociationId: "IBO" },
    { groupId: "known-destination", groupName: "Major Destination", groupType: "destination", ownerAssociationId: null },
  ]) {
    assert.equal(classifyEvent(event({ group })).eventType, "destination", group.groupId);
  }
  assert.equal(classifyEvent(event({ group: { groupId: "tac", groupName: "TAC", groupType: "series" } })).eventType, "local");
  assert.equal(classifyEvent(event({ group: { groupType: "TAC" } })).eventType, "local");
  assert.equal(classifyEvent(event({ group: { groupId: "r100", groupName: "R100", groupType: "R100" } })).eventType, "local");
});

test("standalone allowlist requires verified official identity, source ID, URL, and corroborating identity", () => {
  const { candidate, evidence } = allowlistedCandidate("the-vegas-shoot");
  assert.equal(classifyEvent(candidate, evidence).eventType, "destination");

  assert.equal(classifyEvent(event({ sname: "The Vegas Shoot" })).eventType, "local");
  const unverified = { ...evidence, destinationIdentity: { ...evidence.destinationIdentity, officialDetailVerified: false } };
  assert.equal(classifyEvent(candidate, unverified).eventType, "local");
  const wrongId = { ...evidence, destinationIdentity: { ...evidence.destinationIdentity, officialEventId: "other-id" } };
  assert.equal(classifyEvent(candidate, wrongId).eventType, "local");
  const wrongHost = { ...evidence, destinationIdentity: { ...evidence.destinationIdentity, officialSourceUrl: "https://example.com/events/event-2027" } };
  assert.equal(classifyEvent(candidate, wrongHost).eventType, "local");
  const noLinkedPage = { ...candidate, source: { ...candidate.source, url: "https://calendar.example/events", relatedUrls: [] } };
  assert.equal(classifyEvent(noLinkedPage, evidence).eventType, "local");
  const wrongTitle = { ...candidate, sname: "Ordinary Club Shoot" };
  assert.equal(classifyEvent(wrongTitle, evidence).eventType, "local");
});

test("official NFAA event detail plus stable event ID corroborates a standalone national tournament", () => {
  const url = "https://nfaausa.com/events/event-information/38458";
  const candidate = event({
    sname: "NFAA Marked 3D National Championships",
    source: { externalId: "38458", url, relatedUrls: ["https://nfaausa.com/events/find-an-event"] },
  });
  const evidence = { officialEventDetail: { officialDetailVerified: true, officialEventId: "38458", officialSourceUrl: url } };
  assert.equal(classifyEvent(candidate, evidence).eventType, "destination");
  const genericListing = { ...evidence, officialEventDetail: { ...evidence.officialEventDetail, officialSourceUrl: "https://nfaausa.com/events/" } };
  assert.equal(classifyEvent(candidate, genericListing).eventType, "local");
});

test("allowlist entries carry stable identities, approved designation, official source, and match requirements", () => {
  assert.ok(DESTINATION_ALLOWLIST.length > 0);
  for (const entry of DESTINATION_ALLOWLIST) {
    assert.ok(entry.identityId);
    assert.equal(entry.designation, "destination");
    assert.ok(entry.officialOrganizer);
    assert.match(entry.officialSourceUrl, /^https:\/\//);
    assert.ok(entry.matchingRequirements.length >= 3);
  }
  const { candidate, evidence } = allowlistedCandidate("usa-archery-usat-qualifier-series", { title: "Sponsor Branded Cup" });
  assert.equal(classifyEvent(candidate, evidence).eventType, "destination");
});

test("Association affiliation, fee, venue type, and unverified title do not assign Destination", () => {
  for (const AssocID of ["NFAA", "USA_ARCHERY", "ASA", "IBO"]) {
    assert.equal(classifyEvent(event({ sanctioningAssociationIds: [AssocID] })).eventType, "local", AssocID);
  }
  assert.equal(classifyEvent(event({ sname: "TAC Youth Club Shoot" })).eventType, "local");
  assert.equal(classifyEvent(event({ sname: "Redding Bowmen Monthly Shoot" })).eventType, "local");
  assert.equal(classifyEvent(event({ sname: "USAT Qualifier", endDate: "2027-01-05" }), { entryFeeMin: 500 }).eventType, "local");
});

test("uncorroborated major-event signals are review flags, not classification failures", () => {
  const result = classifyEvent(event({ sname: "Redding Bowmen Regional Championship" }));
  assert.equal(result.eventType, "regional");
  assert.deepEqual(result.reviewFlags, ["destination_identity_unverified"]);
  assert.deepEqual(classifyEvent(event(), { destinationIdentity: { identityId: "unknown-program" } }).reviewFlags, ["destination_identity_unverified"]);
  assert.equal(classifyEvent(event({ sname: "Regular Club Shoot" })).reviewFlags.length, 0);
});

test("classification priority is Destination, Regional, State, then Local", () => {
  const { candidate, evidence } = allowlistedCandidate("the-vegas-shoot", { title: "Vegas Shoot State Regional" });
  assert.equal(classifyEvent(candidate, evidence).eventType, "destination");
  assert.equal(classifyEvent(event({ sname: "State Regional Championship" })).eventType, "regional");
  assert.equal(classifyEvent(event({ sname: "State Championship" })).eventType, "state");
});

test("missing or invalid evidence defaults to local and isDestination always matches eventType", () => {
  assert.equal(classifyEvent({}).eventType, "local");
  assert.equal(classifyEvent(event({ date: "2027-02-30", endDate: "2027-03-05" }), { entryFeeMin: 100 }).eventType, "local");
  for (const result of [
    classifyEvent(event()),
    classifyEvent(event({ sname: "Regional Sectional" })),
    classifyEvent(event({ sname: "State Indoor" })),
    classifyEvent(event({ group: asaGroup })),
  ]) assert.equal(result.isDestination, result.eventType === "destination");
});
