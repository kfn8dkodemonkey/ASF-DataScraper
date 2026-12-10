import test from "node:test";
import assert from "node:assert/strict";
import { parseUaaDetail, normalizeUaaPages } from "./UAA-Events.mjs";
import { processShootCollections } from "../../shoot-processing.mjs";

const detail = ({ title, date, site }) => `
  <html><body>
    <h1 class="eventitem-title">${title}</h1>
    <div class="eventitem-meta-date">${date}</div>
    <div class="eventitem-meta-address">Utah Archery Association <a href="https://maps.google.com/?q=Utah+Archery+Association">(map)</a></div>
    <div class="eventitem-column-content"><p>${site}</p></div>
    <footer>Utah Archery Association 801-573-7518</footer>
  </body></html>`;

const sampleEvents = [
  { title: "BLACK FRIDAY JACKPOT", date: "Saturday, November 28, 2026", site: "BRIGHAM BOWMEN ARCHERY CLUB", url: "https://www.utaharchery.org/event-calendar/2026/11/28/black-friday-jackpot" },
  { title: "ESLAC GOBBLER CLASSIC", date: "Saturday, November 14, 2026", site: "EASTON SALT LAKE ARCHERY CENTER", url: "https://www.utaharchery.org/event-calendar/2026/11/14/eslac-gobbler-classic" },
  { title: "MONEY BALL DROP", date: "Saturday, December 26, 2026", site: "BRIGHAM BOWMEN ARCHERY CLUB", url: "https://www.utaharchery.org/event-calendar/2026/12/26/money-ball-drop" },
  { title: "ESLAC UGLY SWEATER SHOOT", date: "Saturday, December 19, 2026", site: "EASTON SALT LAKE ARCHERY CENTER", url: "https://www.utaharchery.org/event-calendar/2026/12/19/eslac-ugly-sweater-shoot" },
];

test("extracts UAA event dates and description site names without assigning organizers", () => {
  for (const event of sampleEvents) {
    const parsed = parseUaaDetail(detail(event), event.url);
    assert.equal(parsed.title, event.title);
    assert.equal(parsed.physicalSiteName, event.site);
    assert.equal(parsed.hostName, null);
    assert.equal(parsed.eventLocation, null); // no event-specific address, city/state, or coordinates
    assert.equal(parsed.locationLine, "Utah Archery Association (map)");
  }
});

test("keeps incomplete UAA candidates reviewable and never infers UAA as organizer", () => {
  const { candidates } = normalizeUaaPages(sampleEvents.map((event) => ({ url: event.url, html: detail(event) })), {
    now: new Date("2026-11-13T00:00:00.000Z"),
  });
  assert.equal(candidates.length, 4);
  for (const record of candidates) {
    assert.equal(record.status, "needs_review");
    assert.equal(record.hostName, null);
    assert.equal(record.normalizedCandidate.venueId, null);
    assert.equal(record.normalizedCandidate.associationId, undefined);
    assert.equal(record.normalizedCandidate.shootId, null);
    assert.equal(record.physicalSiteName != null, true);
    assert.match(record.reasons.join(" "), /organizing Venue/);
    assert.match(record.reasons.join(" "), /Physical site name is identified/);
  }
  const processed = processShootCollections([], candidates, { today: "2026-11-13" });
  assert.equal(processed.reviewRecords.length, 4);
  for (const record of processed.reviewRecords) {
    assert.equal(record.normalizedCandidate.eventType, "local");
    assert.equal(record.normalizedCandidate.isDestination, false);
    assert.equal(record.normalizedCandidate.durationDays, 1);
  }
});

test("does not treat arbitrary descriptive prose as a physical site name", () => {
  const html = detail({ title: "Archery Classic", date: "Saturday, November 28, 2026", site: "Join us for a fun archery day!" });
  assert.equal(parseUaaDetail(html, "https://www.utaharchery.org/event-calendar/2026/11/28/archery-classic").physicalSiteName, null);
});
