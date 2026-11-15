import test from "node:test";
import assert from "node:assert/strict";
import { applyEventClassification } from "../../candidate-validator.mjs";
import { cbaDetailUrlCandidate, cbaNonShootReason, enrichCbaEventItems, normalizeCbaEvents, parseCbaEventDetail, resolveCbaDetailUrl } from "./CBA-Events.mjs";

const detailHtml = ({ title = "RMAA 4th 3D Shoot", date = "Aug 10, 2025", location = "Academy Archery Club, Colorado Springs CO", extra = "" } = {}) => `<html><body><h1>${title}</h1><p>${date}</p>${location ? `<p>Location: ${location}</p>` : ""}${extra}</body></html>`;

test("accepts only same-site internal JSON links with matching event IDs", () => {
  const item = { id: 2597, title: "RMAA 4th 3D Shoot", url: "/events/2597/RMAA-4th-3D-Shoot" };
  assert.equal(resolveCbaDetailUrl(item), "https://coloradobowhunting.org/events/2597/RMAA-4th-3D-Shoot");
  assert.equal(resolveCbaDetailUrl({ ...item, url: "https://rockymountainarcheryassociation.com/calendar" }), null);
  assert.equal(resolveCbaDetailUrl({ ...item, url: "/events/99/RMAA-4th-3D-Shoot" }), null);
});

test("matches internal sitemap links by numeric ID and corroborating title", () => {
  const item = { id: 2587, title: "2nd Annual American Bowmen Shootoff", url: "http://www.americanbowmen.org/events" };
  assert.equal(resolveCbaDetailUrl(item, [{ eventId: "2587", text: item.title, href: "/events/2587/2nd-Annual-American-Bowmen-Shootoff" }]), "https://coloradobowhunting.org/events/2587/2nd-Annual-American-Bowmen-Shootoff");
  assert.equal(resolveCbaDetailUrl(item, [{ eventId: "2587", text: "Different event", href: "/events/2587/2nd-Annual-American-Bowmen-Shootoff" }]), null);
});

test("uses a candidate internal route only after the fetched page verifies event identity and date range", async () => {
  const item = { id: 3132, title: "No Limits Spot League", start: "2026-11-17T19:00:00", end: "2026-11-17T21:00:00", url: "https://www.nolimitsarchery.com/leagues" };
  assert.equal(cbaDetailUrlCandidate(item), "https://coloradobowhunting.org/events/3132/No-Limits-Spot-League");
  const [verified] = await enrichCbaEventItems([item], [], async () => detailHtml({
    title: "No Limits Spot League", date: "Nov 4, 2025 - Dec 30, 2026", location: "",
  }));
  assert.equal(verified.detailStatus, "verified");
  assert.equal(verified.detailUrl, cbaDetailUrlCandidate(item));
  const [mismatch] = await enrichCbaEventItems([item], [], async () => detailHtml({ title: "Different League" }));
  assert.equal(mismatch.detailStatus, "mismatch");
});

test("captures linked No Limits organizer evidence but keeps post-closure occurrences in review", async () => {
  const item = { id: 3132, title: "No Limits Spot League", start: "2026-11-17T19:00:00", end: "2026-11-17T21:00:00", url: "https://www.nolimitsarchery.com/leagues" };
  const organizerHtml = `<html><head><title>Leagues | No Limits Archery</title></head><body><h2>Spot League</h2><p>Starting 11/4</p><p>3050 E 78th Ave, Denver, CO 80229</p></body></html>`;
  const homepageHtml = `<body>Unfortunately after 17 years, No Limits Archery will be closing on October 4th, 2026.</body>`;
  const [enriched] = await enrichCbaEventItems([item], [], async () => detailHtml({
    title: "No Limits Spot League", date: "Nov 4, 2025 - Dec 30, 2026", location: "",
  }), async () => ({ html: organizerHtml, homepageHtml }));
  assert.equal(enriched.organizerPageStatus, "verified");
  assert.deepEqual(enriched.organizerEvidence, {
    organizer: "No Limits Archery", eventProgram: "Spot League", siteName: "No Limits Archery",
    address: "3050 E 78th Ave", city: "Denver", state: "CO", zip: "80229", closureDate: "2026-10-04",
  });
  const { candidates } = normalizeCbaEvents([enriched]);
  const candidate = candidates[0];
  assert.equal(candidate.hostName, "No Limits Archery");
  assert.equal(candidate.normalizedCandidate.venueId, null);
  assert.equal(candidate.normalizedCandidate.eventLocation, null);
  assert.match(candidate.reasons.join(" "), /closure on 2026-10-04/);
  assert.deepEqual(candidate.normalizedCandidate.source.relatedUrls, [enriched.detailUrl, item.url]);
});

test("parses location and explicit organizer/sanction evidence without conflating site and host", () => {
  const detail = parseCbaEventDetail(detailHtml({ extra: "<p>Hosted by: Colorado Bowhunters Association</p><p>Sanctioned by CBA</p>" }));
  assert.equal(detail.location, "Academy Archery Club, Colorado Springs CO");
  assert.equal(detail.organizer, "Colorado Bowhunters Association");
  assert.equal(detail.cbaSanctionConfirmed, true);
  const unconfirmed = parseCbaEventDetail(detailHtml());
  assert.equal(unconfirmed.cbaSanctionConfirmed, false);
});

test("verified detail enriches title/site while summary occurrence dates and host remain distinct", async () => {
  const item = { id: 2597, title: "RMAA 4th 3D Shoot", start: "2025-08-10T08:00:00", end: "2025-08-10T17:00:00", url: "https://rockymountainarcheryassociation.com/calendar", organizer: "Source Host Club", location: "Bailey, CO" };
  const [result] = await enrichCbaEventItems([item], [{ eventId: "2597", text: item.title, href: "/events/2597/RMAA-4th-3D-Shoot" }], async () => detailHtml());
  assert.equal(result.detailStatus, "verified");
  const { candidates } = normalizeCbaEvents([result]);
  const candidate = candidates[0].normalizedCandidate;
  assert.equal(candidate.sname, item.title);
  assert.equal(candidate.date, "2025-08-10");
  assert.equal(candidate.venueId, "sourcehostclubbaileyco"); // host field, not the detail-page physical site, supplies Venue identity
  assert.equal(candidate.eventLocation.name, "Academy Archery Club");
  assert.equal(candidate.eventLocation.city, "Colorado Springs");
  assert.equal(candidate.source.externalId, "2597");
  assert.deepEqual(candidate.source.relatedUrls, [result.detailUrl]);
});

test("missing detail location preserves summary location and valid summary dates", async () => {
  const item = { id: 44, title: "Club Shoot", start: "2025-08-10T08:00:00", end: "2025-08-10T17:00:00", url: "/events/44/Club-Shoot", organizer: "Club", location: "Bailey, CO" };
  const [result] = await enrichCbaEventItems([item], [], async () => detailHtml({ title: "Club Shoot", date: "Aug 10, 2025", location: "" }));
  assert.equal(result.detailStatus, "verified");
  const candidate = normalizeCbaEvents([result]).candidates[0].normalizedCandidate;
  assert.equal(candidate.venueId, "clubbaileyco");
  assert.equal(candidate.eventLocation.city, "Bailey");
});

test("mismatched title/date details are not used and failed requests remain reviewable", async () => {
  const item = { id: 8, title: "Club Shoot", start: "2025-08-10T08:00:00", end: "2025-08-10T17:00:00", url: "/events/8/Club-Shoot", organizer: "Club", location: "Bailey, CO" };
  const links = [];
  const [mismatch] = await enrichCbaEventItems([item], links, async () => detailHtml({ title: "Other Event" }));
  assert.equal(mismatch.detailStatus, "mismatch");
  assert.equal(normalizeCbaEvents([mismatch]).candidates[0].status, "needs_review");
  const [failed] = await enrichCbaEventItems([item], links, async () => { throw new Error("offline"); });
  assert.equal(failed.detailStatus, "failed");
  assert.match(normalizeCbaEvents([failed]).candidates[0].reasons.join(" "), /could not be verified/);
  const [unmatched] = await enrichCbaEventItems([{ ...item, url: "https://club.example/events" }], [], async () => "");
  assert.equal(unmatched.detailStatus, "mismatch");
});

test("excludes only obvious administrative entries and retains ambiguous archery activities", () => {
  assert.match(cbaNonShootReason("CBA Board of Directors Meeting"), /Administrative/);
  assert.match(cbaNonShootReason("Colorado Secondary Draw Application Deadline"), /deadline/);
  assert.match(cbaNonShootReason("Archery Elk/Deer/Bear Season"), /season/);
  for (const title of ["No Limits Spot League", "CBA Jamboree", "Easterseals Archery Challenge", "Bowhunters Education Conclusion Course"]) assert.equal(cbaNonShootReason(title), null);
  const result = normalizeCbaEvents([
    { id: 1, title: "CBA Board Meeting", start: "2025-01-01" },
    { id: 2, title: "No Limits Spot League", start: "2025-01-01" },
  ]);
  assert.equal(result.discardedRecords.length, 1);
  assert.match(result.discardedRecords[0].reasons[0], /not a Shoot/);
  assert.equal(result.candidates.length, 1);
});

test("confirmed sanctioning evidence remains available for review revalidation", async () => {
  const item = { id: 7, title: "Club Shoot", start: "2025-08-10T08:00:00", end: "2025-08-10T17:00:00", url: "/events/7/Club-Shoot", organizer: "Club", location: "Bailey, CO" };
  const [verified] = await enrichCbaEventItems([item], [], async () => detailHtml({ title: "Club Shoot", extra: "<p>Sanctioned by CBA</p>" }));
  const candidate = normalizeCbaEvents([verified]).candidates[0].normalizedCandidate;
  assert.equal(candidate.classificationEvidence.officialStateAssociation, true);
  applyEventClassification(candidate);
  assert.equal("classificationEvidence" in candidate, true);
  assert.equal(candidate.source.externalId, "7");
});
