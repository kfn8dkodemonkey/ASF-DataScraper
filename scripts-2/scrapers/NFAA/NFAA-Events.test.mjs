import test from "node:test";
import assert from "node:assert/strict";
import { canonicalNfaaOrganizerId, cleanNfaaDescriptionRedundancy, cleanNfaaDescriptionSchedule, extractNfaaSchedule, fetchNfaaCalendarHtml, normalizeNfaaCalendar, parseNfaaEventDetails, parseNfaaEventMapCoordinates, scrapeNfaaEvents, verifyNfaaDestinationEvidence } from "./NFAA-Events.mjs";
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

test("NFAA event detail extracts only explicit occurrence fields and a designated registration link", () => {
  const detail = parseNfaaEventDetails(`
    <h1>Great Lakes Indoor Sectionals &amp; National Series 2027</h1>
    <div class="eventInfo"><h2>About the Event</h2><p>The format consists of the best one of two NFAA 300 blue/white rounds.</p><p>A $15 late fee applies after the early registration deadline.</p></div>
    <div class="eventInfo"><h2>General Information</h2><a href="https://nfaausa.sport80.com/public/wizard/e/38627">Enter Now</a></div>
    <div class="eventInfo"><h2>Event Location</h2></div>`);
  assert.match(detail.description, /best one of two NFAA 300 blue\/white rounds/i);
  assert.deepEqual(detail.shootType, ["Indoor Target"]);
  assert.deepEqual(detail.shootFormat, ["NFAA 300 Round"]);
  assert.equal(detail.entryFee, null, "a late fee is not the event entry fee");
  assert.equal(detail.registrationUrl, "https://nfaausa.sport80.com/public/wizard/e/38627");
});

test("NFAA description cleanup removes only complete sentences exactly represented by validated fields", () => {
  const description = "Discipline: Indoor Target. The two-round scoring rules determine the sectional ranking. Format: NFAA 300 Round. Entry fee: $25 per archer. Registration URL: https://register.example/event/1.";
  const cleaned = cleanNfaaDescriptionRedundancy(description, {
    shootType: ["Indoor Target"],
    shootFormat: ["NFAA 300 Round"],
    entryFee: "$25 per archer",
    registrationUrl: "https://register.example/event/1",
  });
  assert.equal(cleaned, "The two-round scoring rules determine the sectional ranking.");
});

test("NFAA description cleanup preserves schedule, late fees, and narrative that adds meaning", () => {
  const description = "Discipline: Indoor Target. Archers may shoot one or two rounds, and only the highest score counts. Shooting line times are 10am on January 16 and/or January 23. Doors open at 9:30am. A $15 late fee applies after the early registration deadline. Format: NFAA 300 Round with blue/white targets.";
  const cleaned = cleanNfaaDescriptionRedundancy(description, {
    shootType: ["Indoor Target"],
    shootFormat: ["NFAA 300 Round"],
    entryFee: null,
  });
  assert.equal(cleaned, "Archers may shoot one or two rounds, and only the highest score counts. Shooting line times are 10am on January 16 and/or January 23. Doors open at 9:30am. A $15 late fee applies after the early registration deadline. Format: NFAA 300 Round with blue/white targets.");
});

test("NFAA description cleanup requires valid structured values and leaves compound statements intact", () => {
  const description = "Discipline: Indoor Target. Format: NFAA 300 Round; each archer may shoot twice.";
  assert.equal(cleanNfaaDescriptionRedundancy(description, { shootType: "Indoor Target", shootFormat: ["NFAA 300 Round"] }), description);
});

test("NFAA description cleanup preserves unsupported narrative and source qualifiers", () => {
  const examples = [
    "Archers may shoot one or two rounds; only the highest score determines the sectional ranking.",
    "Shooting line times are 10am on January 16 and/or January 23.",
    "A $15 late fee applies after the early registration deadline.",
  ];
  for (const description of examples) {
    assert.equal(cleanNfaaDescriptionRedundancy(description, {
      shootType: ["Indoor Target"],
      shootFormat: ["NFAA 300 Round"],
      entryFee: null,
    }), description);
  }
});

test("explicit entry fee extraction remains separate from late-registration surcharge", () => {
  const detail = parseNfaaEventDetails(`
    <h1>Indoor Shoot</h1>
    <div class="eventInfo"><h2>About the Event</h2><p>Entry Fee: $25 per archer. A $15 late fee applies after the deadline.</p></div>`);
  assert.equal(detail.entryFee, "$25 per archer");
  assert.match(detail.description, /\$15 late fee/i);
});

test("NFAA schedule parser extracts a single-day schedule and multiple lines with local HH:mm values", () => {
  const extracted = extractNfaaSchedule("Shooting line times are Saturday (9am, 12pm).", {
    date: "2027-01-16", endDate: "2027-01-16",
  });
  assert.deepEqual(extracted.schedule, [
    { date: "2027-01-16", label: "Shooting Line (line 1 of 2)", startTime: "09:00" },
    { date: "2027-01-16", label: "Shooting Line (line 2 of 2)", startTime: "12:00" },
  ]);
  assert.deepEqual(extracted.representedClauses, ["Shooting line times are Saturday (9am, 12pm)."]);
});

test("NFAA schedule parser maps multi-day weekdays to dates and keeps sessions as separate entries", () => {
  const extracted = extractNfaaSchedule("Shooting line times are Friday (6:00pm), Saturday (9am, 12:30pm), and Sunday (9am, 12:30pm).", {
    date: "2027-01-15", endDate: "2027-01-17",
  });
  assert.deepEqual(extracted.schedule, [
    { date: "2027-01-15", label: "Shooting Line", startTime: "18:00" },
    { date: "2027-01-16", label: "Shooting Line (line 1 of 2)", startTime: "09:00" },
    { date: "2027-01-16", label: "Shooting Line (line 2 of 2)", startTime: "12:30" },
    { date: "2027-01-17", label: "Shooting Line (line 1 of 2)", startTime: "09:00" },
    { date: "2027-01-17", label: "Shooting Line (line 2 of 2)", startTime: "12:30" },
  ]);
});

test("NFAA schedule parser preserves optional weekdays and alternative sessions", () => {
  const days = extractNfaaSchedule("Shooting line times are 6:30pm on Wednesday and Thursday.", {
    date: "2027-01-13", endDate: "2027-01-14",
  });
  assert.deepEqual(days.schedule, [
    { date: "2027-01-13", label: "Shooting Line (Wednesday)", startTime: "18:30" },
    { date: "2027-01-14", label: "Shooting Line (Thursday)", startTime: "18:30" },
  ]);

  const sessions = extractNfaaSchedule("Shooting line times are Saturday (9am or 12pm).", {
    date: "2027-01-16", endDate: "2027-01-16",
  });
  assert.deepEqual(sessions.schedule.map(entry => entry.label), [
    "Shooting Line (alternative session 1 of 2)",
    "Shooting Line (alternative session 2 of 2)",
  ]);
});

test("NFAA schedule parser preserves alternative dates and explicitly worded doors/practice times", () => {
  const description = "Shooting line times are 10am on January 16 and/or January 23. The doors will open at 9:30am for warm up and check in. New targets will go up at 10am for the archers first official practice end. Archers may shoot one or two rounds. A $15 late fee applies after the early registration deadline.";
  const extracted = extractNfaaSchedule(description, { date: "2027-01-16", endDate: "2027-01-23" });
  assert.deepEqual(extracted.schedule, [
    { date: "2027-01-16", label: "Shooting Line (alternative: January 16 and/or January 23)", startTime: "10:00" },
    { date: "2027-01-23", label: "Shooting Line (alternative: January 16 and/or January 23)", startTime: "10:00" },
    { label: "Doors Open (warm-up and check-in)", startTime: "09:30" },
    { label: "Targets Set for First Official Practice End", startTime: "10:00" },
  ]);
  const cleaned = cleanNfaaDescriptionSchedule(description, extracted.schedule, extracted.representedClauses);
  assert.equal(cleaned, "Archers may shoot one or two rounds. A $15 late fee applies after the early registration deadline.");
  assert.match(extracted.schedule[0].label, /and\/or/);
  assert.ok(extracted.schedule.every(entry => entry.startTime && !entry.endTime));
});

test("NFAA schedule parser leaves ambiguous and relative schedules in the description", () => {
  const description = "Shooting line times are Wednesday (6pm). Doors open 30 minutes prior to each line time.";
  const extracted = extractNfaaSchedule(description, { date: "2027-01-13", endDate: "2027-01-20" });
  assert.deepEqual(extracted.schedule, []);
  assert.deepEqual(extracted.representedClauses, []);
  assert.equal(cleanNfaaDescriptionSchedule(description, extracted.schedule, extracted.representedClauses), description);
});

test("NFAA detail parser extracts and cleans fully represented schedule clauses but keeps rule context", () => {
  const detail = parseNfaaEventDetails(`
    <h1>Indoor Sectional</h1>
    <div class="eventInfo"><h2>About the Event</h2><p>Shooting line times are Saturday (9am, 12pm).</p><p>Archers may shoot one or two rounds.</p></div>`, {
    date: "2027-01-16", endDate: "2027-01-16",
  });
  assert.equal(detail.description, "Shooting line times are Saturday (9am, 12pm). Archers may shoot one or two rounds.");
  assert.equal(cleanNfaaDescriptionSchedule(detail.description, detail.schedule, detail.scheduleDescriptionSegments), "Archers may shoot one or two rounds.");
});

test("NFAA parser does not infer type, fee, or registration from missing evidence", () => {
  const detail = parseNfaaEventDetails(`<h1>Club Shoot</h1><div class="eventInfo"><h2>About the Event</h2><p>Details coming soon.</p></div>`);
  assert.deepEqual(detail.shootType, []);
  assert.deepEqual(detail.shootFormat, []);
  assert.equal(detail.entryFee, null);
  assert.equal(detail.registrationUrl, null);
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
  }, {
    skipUncachedGeocoding: true,
    coordinateCache: new Map([["address|23655 fm 306, canyon lake, tx, usa", { lat: 29.9441253, lng: -98.3517184 }]]),
  });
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
