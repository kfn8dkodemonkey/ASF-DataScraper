import test from "node:test";
import assert from "node:assert/strict";
import { normalizeClubRows } from "./ASA-Clubs.mjs";

test("ASA Club rows preserve directory provenance without inventing a club website", () => {
  const html = `<table><tr id="club-17">
    <td>Active</td><td><div>North Range Archery Club</div></td><td>Alex Example</td>
    <td>120 Main Street<br>Denver, CO 80202</td><td>(303) 555-0100 alex@example.org</td>
  </tr></table>`;
  const { candidates, discarded } = normalizeClubRows(html);
  assert.equal(discarded.length, 0);
  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  assert.equal(candidate.venueType, "Club");
  assert.equal(candidate.location.address, "120 Main Street");
  assert.equal(candidate.location.city, "Denver");
  assert.equal(candidate.location.state, "CO");
  assert.equal(candidate.contact.phone, "(303) 555-0100");
  assert.equal(candidate.contact.email, "alex@example.org");
  assert.equal(candidate.contact.website, null);
  assert.equal(candidate.isClaimed, false);
  assert.equal(candidate.source.externalId, "club-17");
  assert.equal(candidate.source.url, "https://asaarchery.com/federation-clubs/clubs/");
  assert.equal(Object.hasOwn(candidate, "isVerified"), false);
});

test("expired ASA directory rows are not emitted as Venue candidates", () => {
  const html = `<table><tr><td>Expired</td><td>Old Club</td><td></td><td>1 Main Street<br>Denver, CO 80202</td><td></td></tr></table>`;
  const { candidates, discarded } = normalizeClubRows(html);
  assert.equal(candidates.length, 0);
  assert.equal(discarded.length, 0);
});
