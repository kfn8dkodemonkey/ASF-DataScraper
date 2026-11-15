import test from "node:test";
import assert from "node:assert/strict";
import { canonicalNfaaOrganizerId, fetchNfaaCalendarHtml, normalizeNfaaCalendar, parseNfaaEventDetails, parseNfaaEventMapCoordinates, scrapeNfaaEvents, verifyNfaaDestinationEvidence } from "./NFAA-Events.mjs";
import { geocodeShootLocations, resolveLocationCoordinates } from "../../location-utils.mjs";

test("NFAA organizer is mapped only from an explicit canonical Host Name", () => {
  assert.equal(canonicalNfaaOrganizerId("NFAA"), "NFAA");
  assert.equal(canonicalNfaaOrganizerId("National Field Archery Association"), "NFAA");
  assert.equal(canonicalNfaaOrganizerId("NFAA Foundation"), null);
  assert.equal(canonicalNfaaOrganizerId(null), null);
});

test("cached-only geocoding option is rejected for database apply mode", async () => {
  await assert.rejects(
    scrapeNfaaEvents({ apply: true, skipUncachedGeocoding: true }),
    /preview-only/,
  );
});

test("NFAA standalone Destination evidence needs official event URL, stable ID, and corroborating title", () => {
  assert.deepEqual(verifyNfaaDestinationEvidence({
    sourceUrl: "https://nfaausa.com/events/event-information/38458",
    sourceId: "38458",
    calendarTitle: "NFAA Marked 3D National Championships",
    detailTitle: "NFAA Marked 3D National Championships",
  }), {
    officialDetailVerified: true,
    officialEventId: "38458",
    officialSourceUrl: "https://nfaausa.com/events/event-information/38458",
  });
  assert.equal(verifyNfaaDestinationEvidence({
    sourceUrl: "https://nfaausa.com/events/event-information/38458",
    sourceId: "38458",
    calendarTitle: "NFAA Marked 3D National Championships",
    detailTitle: "Local Club Shoot",
  }), null);
  assert.equal(verifyNfaaDestinationEvidence({
    sourceUrl: "https://example.com/events/event-information/38458",
    sourceId: "38458",
    calendarTitle: "NFAA Marked 3D National Championships",
    detailTitle: "NFAA Marked 3D National Championships",
  }), null);
  assert.equal(verifyNfaaDestinationEvidence({
    sourceUrl: "https://nfaausa.com/events/event-information/38458",
    sourceId: null,
    calendarTitle: "NFAA Marked 3D National Championships",
    detailTitle: "NFAA Marked 3D National Championships",
  }), null);
});

test("NFAA calendar pagination fetches the Load More page and restores event 38634", async () => {
  const initial = `
    <select id="level"><option value="" selected>All</option></select>
    <select id="category"><option value="" selected>All</option></select>
    <select id="distance"><option value="" selected>All</option></select>
    <input id="zipcode" value=""><input id="keyword" value="">
    <div class="eventsCalendar">
      <a href="/events/event-information/38630">Jan 16, 2027 - Jan 23, 2027 Southwest Indoor Sectionals &amp; National Series 2027 - Impact Archery Las Vegas, Nevada</a>
      <a href="#" class="loadMoreEvents" data-page="1" data-limit="48">Load More</a>
    </div>`;
  const nextPage = `<a href="/events/event-information/38634">Feb 13, 2027 - Feb 14, 2027 Mid-Atlantic Indoor Sectionals &amp; National Series 2027 - Straight Arrow Archery New Hartford, New York</a>~~~~~<input type="hidden" value="hide" id="hide" />`;
  const requests = [];
  const html = await fetchNfaaCalendarHtml({
    get: async (url, options) => {
      requests.push({ url: String(url), options });
      return { data: requests.length === 1 ? initial : nextPage };
    },
  });

  assert.equal(requests.length, 2);
  const ajaxUrl = new URL(requests[1].url);
  assert.equal(ajaxUrl.pathname, "/php/ajax/filterCompetitions.php");
  assert.equal(ajaxUrl.searchParams.get("page"), "1");
  assert.equal(ajaxUrl.searchParams.get("run"), "true");
  assert.equal(ajaxUrl.searchParams.get("distance"), "0");
  const parsed = normalizeNfaaCalendar(html, { now: new Date("2026-11-13T00:00:00Z") });
  const restored = parsed.candidates.find(record => record.sourceId === "38634");
  assert.ok(restored);
  assert.equal(restored.normalizedCandidate.sname, "Mid-Atlantic Indoor Sectionals & National Series 2027 - Straight Arrow Archery New Hartford, New York");
  assert.equal(restored.normalizedCandidate.date, "2027-02-13");
  assert.equal(restored.normalizedCandidate.endDate, "2027-02-14");
});

test("NFAA event 38634 detail page confirms host contact and physical location fields", () => {
  const detail = parseNfaaEventDetails(`
    <h1>Mid-Atlantic Indoor Sectionals &amp; National Series 2027 - Straight Arrow Archery</h1>
    <main>Host Name: Chad Barth Address: 54 Kellogg Rd, Suite 85, New Hartford, New York, United States of America, 13413 Primary Contact Phone: (607) 435-2041 Primary Contact Email: cbarth@nycm.com</main>`);
  assert.equal(detail.eventTitle, "Mid-Atlantic Indoor Sectionals & National Series 2027 - Straight Arrow Archery");
  assert.equal(detail.hostName, "Chad Barth");
  assert.deepEqual(detail.eventLocation, {
    name: null,
    address: "54 Kellogg Rd, Suite 85",
    city: "New Hartford",
    state: "NY",
    zip: "13413",
    lat: null,
    lng: null,
  });
});

test("NFAA location parser uses only the Event Location map embed", () => {
  const detail = parseNfaaEventDetails(`
    <div class="eventInfo"><h2>About the Event</h2><iframe src="https://www.google.com/maps/embed/v1/place?q=10,20"></iframe></div>
    <div class="eventInfo spaceTop"><h2>Event Location</h2><div class="mapHolderNew"><iframe src="https://www.google.com/maps/embed/v1/place?key=test&amp;q=41.25,-72.5"></iframe></div></div>
    <div class="eventInfo"><h2>Contact Us</h2><iframe src="https://www.google.com/maps/embed/v1/place?q=30,40"></iframe></div>`);
  assert.deepEqual(detail.mapCoordinates, { lat: 41.25, lng: -72.5 });
});

test("NFAA map coordinates reject missing, malformed, out-of-range, and unrelated URLs", () => {
  assert.equal(parseNfaaEventMapCoordinates(null), null);
  assert.equal(parseNfaaEventMapCoordinates("https://www.google.com/maps/embed/v1/place?q=not-coordinates"), null);
  assert.equal(parseNfaaEventMapCoordinates("https://www.google.com/maps/embed/v1/place?q=91,10"), null);
  assert.equal(parseNfaaEventMapCoordinates("https://www.google.com/maps/embed/v1/place?q=10,181"), null);
  assert.equal(parseNfaaEventMapCoordinates("https://example.com/maps/embed/v1/place?q=10,20"), null);
});

test("official map coordinates match the seven previously discrepant NFAA events", () => {
  const expected = {
    "38623": [29.936343, -98.2859643],
    "38679": [40.576395, -122.383651],
    "38633": [64.8194668, -147.7048235],
    "38675": [38.834699, -104.860095],
    "38629": [40.083054, -74.57068],
    "38646": [38.6833527, -77.5007957],
    "38668": [41.8173294, -75.6795672],
  };
  for (const [sourceId, [lat, lng]] of Object.entries(expected)) {
    const detail = parseNfaaEventDetails(`
      <h1>Event ${sourceId}</h1>
      <main>Host Name: Event Host Address: 123 Main St, Sample City, Colorado, United States of America, 80000 Primary Contact Phone: 555-0100</main>
      <div class="eventInfo spaceTop"><h2>Event Location</h2><div class="mapHolderNew"><iframe src="https://www.google.com/maps/embed/v1/place?q=${lat},${lng}"></iframe></div></div>`);
    assert.deepEqual(detail.mapCoordinates, { lat, lng }, `source event ${sourceId}`);
    assert.deepEqual([detail.eventLocation.lat, detail.eventLocation.lng], [lat, lng], `eventLocation ${sourceId}`);
  }
});

test("official event-map coordinates override cached geocoding without changing organizer or event identity", async () => {
  const cached = await resolveLocationCoordinates({
    address: "23655 FM 306", city: "Canyon Lake", state: "TX",
  }, { skipUncachedGeocoding: true });
  assert.deepEqual(cached, { lat: 29.9441253, lng: -98.3517184 });
  const mapLocation = {
    name: null, address: "23655 FM 306", city: "Canyon Lake", state: "TX", zip: "78133",
    lat: 29.936343, lng: -98.2859643,
  };
  const records = [{
    status: "valid",
    reasons: [],
    coordinateEvidence: { source: "official_event_map", precision: "event_specific", approximate: false, reason: null },
    normalizedCandidate: {
      shootId: "existing-stable-shoot-id", sname: "Southern Indoor Sectionals & National Series 2027",
      venueId: "archershavencanyonlaketx", date: "2027-01-16", endDate: "2027-01-17",
      eventType: "regional", isDestination: false, eventLocation: mapLocation,
      source: { externalId: "38623" },
    },
  }];
  const result = await geocodeShootLocations(records, {
    skipUncachedGeocoding: true,
    allowCityFallbackWhenAddressPresent: false,
    requireVerifiedAddressMatch: true,
  });
  assert.equal(result.ready.length, 1);
  assert.equal(result.review.length, 0);
  assert.deepEqual([result.ready[0].normalizedCandidate.eventLocation.lat, result.ready[0].normalizedCandidate.eventLocation.lng], [29.936343, -98.2859643]);
  assert.equal(result.ready[0].normalizedCandidate.venueId, "archershavencanyonlaketx");
  assert.equal(result.ready[0].normalizedCandidate.shootId, "existing-stable-shoot-id");
  assert.equal(result.ready[0].normalizedCandidate.date, "2027-01-16");
  assert.equal(result.ready[0].normalizedCandidate.eventType, "regional");
  assert.deepEqual(result.ready[0].coordinateEvidence, {
    source: "official_event_map", precision: "event_specific", approximate: false, reason: null,
  });
});
