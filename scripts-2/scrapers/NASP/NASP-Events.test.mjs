import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import { normalizeNaspEvents, parseEventDetail, scrapeNaspEvents } from "./NASP-Events.mjs";
import { applyEventClassification, validateV2Candidate } from "../../candidate-validator.mjs";
import { structuralId, structuralVenueId } from "../../insert-only.mjs";

function eventRecord({ id = "tid=321", title = "School Tournament", date = "2027-01-10", endDate = "2027-01-11", location = { name: "School Gym", address: null, city: "Springfield", state: "KY", zip: null, lat: null, lng: null }, html = null, fetchError = null } = {}) {
  return { sourceUrl: `https://nasptournaments.org/TournamentDetail.aspx?${id}`, linkText: title,
    text: `${title} 1/10/2027 - 1/11/2027`, cells: [date, endDate], eventLocation: location,
    html, fetchError, detailStatus: fetchError ? "unavailable" : html ? "fetched" : "not_fetched" };
}

function detail({ title = "School Tournament", host = null, hostAddress = null, site = "School Gym", date = "1/10/2027 - 1/11/2027", siteAddress = "100 Main St, Springfield, KY 40000" } = {}) {
  const [street, city, stateZip] = siteAddress.split(",").map(value => value.trim());
  const [state, zip] = stateZip.split(/\s+/);
  return `<html><body><span id="ctl00_ContentPlaceHolder1_Label_title">${title}</span>
    <div id="ctl00_ContentPlaceHolder1_Panel_dates_no_logo"><span id="ctl00_ContentPlaceHolder1_Label_tournament_dates_no_logo">Tournament Dates ${date}</span></div>
    <div id="ctl00_ContentPlaceHolder1_Panel_site_info"><span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_DESCRIPTIONLabel">${site}</span>
      <span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_STREET_1Label">${street}</span><span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_CITYLabel">${city}</span>
      <span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_STATELabel">${state}</span><span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_ZIPLabel">${zip}</span></div>
    ${host ? `<div>Host: ${host}</div>` : ""}${hostAddress ? `<div>Organizer Address: ${hostAddress}</div>` : ""}</body></html>`;
}


const auditedDetails = [
  { id: "17833", title: 'Lincoln "Howliday Shoot Out" 3D Tournament', date: "2026-12-21", endDate: "2026-12-21", site: "Lincoln Middle School Gym", street: "506 E P Rothrock Dr", city: "Lincoln", state: "AR", zip: "72744", type: "tournament", other: "1392 E Pridemore Dr. Lincoln, AR 72744 is the location for the Bullseye competition." },
  { id: "17320", title: 'Lincoln "Howliday Shootout"', date: "2026-12-21", endDate: "2026-12-21", site: "Lincoln High School", street: "1392 E Pridemore", city: "Lincoln", state: "AR", zip: "72744", type: "tournament", other: "506 E Rothrock Dr. Lincoln, AR 72744 is the location for the 3D competition." },
  { id: "17834", title: "Wolves Winter Classic 3D Tournament", date: "2027-01-09", endDate: "2027-01-09", site: "Lincoln Middle School Gym", street: "506 E P Rothrock Dr", city: "Lincoln", state: "AR", zip: "72744", type: "tournament" },
  { id: "17321", title: "Wolves' Winter Classic", date: "2027-01-09", endDate: "2027-01-09", site: "Lincoln High School", street: "1392 E Pridemore", city: "Lincoln", state: "AR", zip: "72744", type: "tournament" },
  { id: "18393", title: "Superhero Shootout State Qualifier", date: "2026-12-12", endDate: "2026-12-12", site: "New location (Formerly Stivers Aquatic Center)", street: "110 Barner Ln", city: "Barbourville", state: "KY", zip: "40906", type: "tournament" },
  { id: "18126", title: "Fairhope Pirate Bash", date: "2026-11-19", endDate: "2026-11-21", site: "Fairhope Middle School", street: "2 Pirate Drive", city: "Fairhope", state: "AL", zip: "36532", type: "tournament" },
  { id: "18228", title: "Phillips Preparatory Middle Tournament", date: "2026-12-03", endDate: "2026-12-05", site: "Phillips Preparatory Middle", street: "3255 Old Shell Road", city: "Mobile", state: "AL", zip: "36607", type: "tournament" },
  { id: "18222", title: "Faith Academy Tournament", date: "2026-12-10", endDate: "2026-12-12", site: "Bayou la Batre Community Center", street: "12745 Padgett Switch Road", city: "Irvington", state: "AL", zip: "36544", type: "tournament" },
  { id: "18224", title: "H&E Archery 3-D Tournament", date: "2026-12-10", endDate: "2026-12-12", site: "Bayou la Batre Community Center", street: "12745 Padgett Switch Road", city: "Irvington", state: "AL", zip: "36544", type: "tournament" },
  { id: "18384", title: "Compass Point Co-Op", date: "2026-12-17", endDate: "2026-12-19", site: "Bayou la Batre Community Center", street: "12745 Padgett Switch Road", city: "Irvington", state: "AL", zip: "36544", type: "tournament" },
  { id: "18283", title: "Grand Bay Middle School Bulleye (State Qualifier)", date: "2027-01-28", endDate: "2027-01-30", site: "Grand Bay Middle School", street: "12800 Cunningham Road", city: "Grand Bay", state: "AL", zip: "36541", type: "tournament" },
  { id: "17475", title: 'AAU Cullman Series "State Qualifier Warmup" Tournament', date: "2027-02-15", endDate: "2027-02-17", site: "Cullman Omniplex", street: "1634 Field of Miracles Drive SW", city: "Cullman", state: "AL", zip: "35055", type: "tournament" },
  { id: "15735", title: "H&E Archery State Qualifier", date: "2027-02-18", endDate: "2027-02-20", site: "Bayou la Batre Community Center", street: "12745 Padgett Switch Road", city: "Irvington", state: "AL", zip: "36544", type: "save" },
  { id: "15603", title: "Centershot Alabama State 3D Tournament - Note - Inside for 2027", date: "2027-03-26", endDate: "2027-03-27", site: "Point Mallard Park", street: "2901 Point Mallard Circle", city: "Decatur", state: "AL", zip: "35603", type: "save" },
  { id: "18134", title: "The Desert Showdown - NUSD State Qualifier", date: "2026-12-04", endDate: "2026-12-05", site: "Dillon's Western Trails Ranch", street: "37839 N. US Hwy 60", city: "Morristown", state: "AZ", zip: "85342", type: "tournament" },
  { id: "15866", title: "Centershot Christmas Classic Virtual Tournament", date: "2026-11-30", endDate: "2026-12-16", site: null, street: null, city: null, state: null, zip: null, type: "save", virtual: true },
  { id: "18385", title: "H&E Archery 3-D Tournament", date: "2026-12-17", endDate: "2026-12-19", site: "Bayou la Batre Community Center", street: "12745 Padgett Switch Road", city: "Irvington", state: "AL", zip: "36544", type: "tournament" },
  { id: "17448", title: "Supreme Shooter", date: "2027-01-15", endDate: "2027-01-15", site: "Supreme Courts", street: "4100 AL Hwy 69", city: "Guntersville", state: "AL", zip: "35976", type: "tournament" },
  { id: "17474", title: 'AAU Cullman Series "New Year, New Champion" Tournament', date: "2027-01-18", endDate: "2027-01-20", site: "Cullman Omniplex", street: "1634 Field of Miracles Drive SW", city: "Cullman", state: "AL", zip: "35055", type: "tournament" },
  { id: "18349", title: "Ashland Elementary Archery Tournament", date: "2027-01-22", endDate: "2027-01-22", site: "Ashland Elementary School Gym", street: "223 3rd Street", city: "Ashland", state: "AL", zip: "36251", type: "tournament" },
];

function auditedDetailHtml(event) {
  if (event.type === "save") {
    const query = event.street ? `${event.street} ${event.city} ${event.state} ${event.zip}` : "";
    return `<html><body><h3><span id="ctl00_ContentPlaceHolder1_Label_event_name">${event.title}</span></h3>
      <span id="ctl00_ContentPlaceHolder1_Label_start_date">${event.date.slice(5, 7)}/${event.date.slice(8, 10)}/${event.date.slice(0, 4)}</span>
      <span id="ctl00_ContentPlaceHolder1_Label_end_date">${event.endDate.slice(5, 7)}/${event.endDate.slice(8, 10)}/${event.endDate.slice(0, 4)}</span>
      <span id="ctl00_ContentPlaceHolder1_Label_location_name">${event.site || ""}</span>
      <span id="ctl00_ContentPlaceHolder1_Label_city">${event.city || ""}</span><span id="ctl00_ContentPlaceHolder1_Label_state">${event.state || ""}</span>
      ${query ? `<a href="http://maps.google.com/?q=${encodeURIComponent(query)}">Google Directions</a>` : ""}</body></html>`;
  }
  const dateLabel = event.date === event.endDate ? `Tournament Date ${Number(event.date.slice(5, 7))}/${Number(event.date.slice(8, 10))}/${event.date.slice(0, 4)}` : `Tournament Dates ${Number(event.date.slice(5, 7))}/${Number(event.date.slice(8, 10))}/${event.date.slice(0, 4)}-${Number(event.endDate.slice(5, 7))}/${Number(event.endDate.slice(8, 10))}/${event.endDate.slice(0, 4)}`;
  return `<html><body><span id="ctl00_ContentPlaceHolder1_Label_title">${event.title}</span>
    <div id="ctl00_ContentPlaceHolder1_Panel_dates_no_logo"><span id="ctl00_ContentPlaceHolder1_Label_tournament_dates_no_logo">${dateLabel}</span></div>
    <div id="ctl00_ContentPlaceHolder1_Panel_site_info"><span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_DESCRIPTIONLabel">${event.site}</span>
      <span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_STREET_1Label">${event.street}</span>
      <span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_CITYLabel">${event.city}</span><span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_STATELabel">${event.state}</span>
      <span id="ctl00_ContentPlaceHolder1_DataList1_ctl00_ZIPLabel">${event.zip}</span></div>${event.other ? `<p>${event.other}</p>` : ""}</body></html>`;
}

test("physical event site does not become the organizing Venue", () => {
  const result = normalizeNaspEvents([eventRecord({ html: detail() })]);
  const candidate = result.candidates[0].normalizedCandidate;
  assert.equal(candidate.eventLocation.name, "School Gym");
  assert.equal(candidate.venueId, null);
  assert.equal(candidate.shootId, null);
  assert.ok(result.candidates[0].reasons.some(reason => reason.includes("explicitly identify a host")));
  assert.ok(result.candidates[0].diagnostics.some(item => item.code === "organizer_unknown"));
});

test("explicit organizer distinct from physical site requires its own source-confirmed Venue location", () => {
  const parsed = parseEventDetail(detail({ host: "Springfield Archery Club" }), { city: "Springfield", state: "KY" });
  assert.equal(parsed.host, "Springfield Archery Club");
  assert.equal(parsed.eventLocation.name, "School Gym");
  assert.equal(parsed.hostLocation, null);
  const candidate = normalizeNaspEvents([eventRecord({ html: detail({ host: "Springfield Archery Club" }) })]).candidates[0].normalizedCandidate;
  assert.equal(candidate.venueId, null);
  assert.equal(candidate.eventLocation.name, "School Gym");
});

test("explicit organizer with separately confirmed organizer address gets deterministic IDs", () => {
  const html = detail({ host: "Springfield Archery Club", hostAddress: "44 Club Rd, Springfield, KY 40000" });
  const record = eventRecord({ html });
  const candidate = normalizeNaspEvents([record]).candidates[0].normalizedCandidate;
  const expectedVenueId = structuralVenueId("Springfield Archery Club", "Springfield", "KY");
  assert.equal(candidate.venueId, expectedVenueId);
  assert.equal(candidate.shootId, structuralId(candidate.sname, candidate.date, expectedVenueId));
  assert.equal(candidate.eventLocation.name, "School Gym");
  assert.equal(candidate.sanctioningAssociationIds[0], "NASP");
});

test("incomplete candidates are classified before review, with a Boolean isLeague", () => {
  const record = eventRecord({ id: "elid=99", title: "State Championship", date: "invalid", endDate: "invalid", html: null });
  const result = normalizeNaspEvents([record]);
  const candidate = result.reviewRecords[0].normalizedCandidate;
  assert.equal(candidate.eventType, "state");
  assert.equal(candidate.isDestination, false);
  assert.equal(candidate.durationDays, null);
  assert.equal(candidate.isLeague, false);
  assert.equal(candidate.sanctioningAssociationIds[0], "NASP");
  assert.equal(result.reviewRecords[0].sourceId, "99");
});

test("long duration alone does not promote a NASP tournament to Destination", () => {
  const candidate = normalizeNaspEvents([eventRecord({ date: "2027-01-10", endDate: "2027-01-15", html: detail({ date: "1/10/2027 - 1/15/2027" }) })]).candidates[0].normalizedCandidate;
  assert.equal(candidate.eventType, "local");
  assert.equal(candidate.isDestination, false);
  assert.equal(candidate.durationDays, 6);
});

test("missing source tournament IDs remain null and produce explicit diagnostics", () => {
  const record = eventRecord({ id: "", html: detail() });
  record.sourceUrl = "https://nasptournaments.org/TournamentDetail.aspx";
  const row = normalizeNaspEvents([record]).candidates[0];
  assert.equal(row.sourceId, null);
  assert.equal(row.normalizedCandidate.source.externalId, null);
  assert.ok(row.diagnostics.some(item => item.code === "missing_source_id"));
  assert.ok(row.reasons.some(reason => reason.includes("stable tournament ID")));
});

test("failed detail requests are review diagnostics, not candidate persistence fields", () => {
  const row = normalizeNaspEvents([eventRecord({ html: null, fetchError: "fixture offline" })]).candidates[0];
  assert.equal(row.detailStatus, "unavailable");
  assert.ok(row.diagnostics.some(item => item.code === "detail_unavailable"));
  assert.equal(Object.hasOwn(row.normalizedCandidate, "diagnostics"), false);
  assert.equal(Object.hasOwn(row.normalizedCandidate, "detailStatus"), false);
});

test("diagnostics do not violate Shoot schema or validation shape", async () => {
  const candidate = normalizeNaspEvents([eventRecord({ html: detail() })]).candidates[0].normalizedCandidate;
  const Shoot = mongoose.model("NaspNormalizationRegressionShoot", ShootV2Schema);
  assert.deepEqual(validateV2Candidate(candidate, "Shoot").filter(reason => !reason.includes("organizer reference") && !reason.includes("exactly one organizing Venue") && !reason.includes("shootId must use") && !reason.includes("geocoded coordinates")), []);
  const persisted = new Shoot({ ...candidate, venueId: structuralVenueId("Placeholder Club", "Springfield", "KY"), shootId: structuralId(candidate.sname, candidate.date, structuralVenueId("Placeholder Club", "Springfield", "KY")) });
  assert.equal(Object.hasOwn(persisted.toObject(), "diagnostics"), false);
  assert.equal(Object.hasOwn(persisted.toObject(), "detailStatus"), false);
  applyEventClassification(candidate);
  assert.equal(Object.hasOwn(candidate, "classificationEvidence"), false);
});


test("the 20 audited NASP detail pages extract event identity and their own main physical-location block", () => {
  const records = auditedDetails.map(event => {
    const isEl = event.type === "save";
    const sourceUrl = `https://nasptournaments.org/${isEl ? "ELDetail.aspx?elid=" : "TournamentDetail.aspx?tid="}${event.id}`;
    return {
      sourceUrl, linkText: event.title, text: `${event.title} ${event.date}`, cells: [event.date, event.endDate],
      eventLocation: event.city && event.state ? { name: null, address: null, city: event.city, state: event.state, zip: null, lat: null, lng: null } : null,
      html: auditedDetailHtml(event), detailStatus: "fetched",
    };
  });
  const result = normalizeNaspEvents(records, { now: new Date("2026-11-13T12:00:00Z") });
  assert.equal(result.candidates.length, 20);
  assert.equal(result.reviewRecords.length, 0);
  assert.equal(result.candidates.filter(row => row.details.isVirtual).length, 1);
  assert.equal(result.candidates.filter(row => row.normalizedCandidate.eventLocation?.address).length, 19);
  for (let i = 0; i < auditedDetails.length; i++) {
    const event = auditedDetails[i];
    const row = result.candidates[i];
    const candidate = row.normalizedCandidate;
    assert.equal(candidate.source.externalId, event.id);
    assert.equal(candidate.source.url, row.sourceUrl);
    assert.equal(candidate.sname, event.title);
    assert.equal(candidate.date, event.date);
    assert.equal(candidate.endDate, event.endDate);
    assert.equal(row.details.isVirtual, event.virtual === true);
    if (event.site) {
      assert.deepEqual(candidate.eventLocation, {
        name: event.site,
        address: `${event.street}, ${event.city}, ${event.state} ${event.zip}`,
        city: event.city, state: event.state, zip: event.zip, lat: null, lng: null,
      });
    } else {
      assert.equal(candidate.eventLocation, null);
    }
    assert.equal(candidate.venueId, null);
    assert.equal(candidate.associationId, undefined);
    assert.ok(row.reasons.includes("Source does not explicitly identify a host or organizer"));
    assert.ok(row.diagnostics.some(item => item.code === "organizer_unknown"));
  }
});

test("Lincoln detail cards do not leak the other gym address into an event location", () => {
  const rows = normalizeNaspEvents(auditedDetails.slice(0, 4).map(event => ({
    sourceUrl: `https://nasptournaments.org/TournamentDetail.aspx?tid=${event.id}`, linkText: event.title,
    text: event.title, cells: [event.date, event.endDate], html: auditedDetailHtml(event),
  }))).candidates;
  assert.equal(rows[0].normalizedCandidate.eventLocation.name, "Lincoln Middle School Gym");
  assert.match(rows[0].normalizedCandidate.eventLocation.address, /506 E P Rothrock/);
  assert.equal(rows[1].normalizedCandidate.eventLocation.name, "Lincoln High School");
  assert.match(rows[1].normalizedCandidate.eventLocation.address, /1392 E Pridemore/);
  assert.equal(rows[2].normalizedCandidate.eventLocation.name, "Lincoln Middle School Gym");
  assert.equal(rows[3].normalizedCandidate.eventLocation.name, "Lincoln High School");
});


test("cached-only geocoding is preview-only and cannot enter the apply path", async () => {
  await assert.rejects(scrapeNaspEvents({ apply: true, skipUncachedGeocoding: true }), /preview-only/);
});
