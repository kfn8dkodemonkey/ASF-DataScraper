import test from "node:test";
import assert from "node:assert/strict";
import { isVerifiedExactAddressResult, resolveLocationCoordinates } from "./location-utils.mjs";

test("cached-only geocoding uses existing city coordinates after an uncached address miss", async () => {
  const result = await resolveLocationCoordinates({
    address: "uncached fixture address 774201",
    city: "Albertville",
    state: "AL",
  }, {
    skipUncachedGeocoding: true,
    coordinateCache: new Map([["city|albertville|al", { lat: 34.2676, lng: -86.2089 }]]),
  });
  assert.ok(Number.isFinite(result?.lat));
  assert.ok(Number.isFinite(result?.lng));
});

test("cached-only geocoding returns no coordinates for an uncached location", async () => {
  const result = await resolveLocationCoordinates({
    city: "Uncached Fixture City 774201",
    state: "ZZ",
  }, { skipUncachedGeocoding: true });
  assert.equal(result, null);
});

test("callers can prohibit city/state fallback when a street address is present", async () => {
  const result = await resolveLocationCoordinates({
    address: "uncached event address 774202",
    city: "Albertville",
    state: "AL",
  }, { skipUncachedGeocoding: true, allowCityFallbackWhenAddressPresent: false });
  assert.equal(result, null);
});

test("verified address results must match the source house number and normalized street", () => {
  const location = { address: "12506 Izaak Walton Dr", city: "Bristow", state: "VA" };
  assert.equal(isVerifiedExactAddressResult(location, {
    lat: "38.68", lon: "-77.50",
    address: { house_number: "12506", road: "Izaak Walton Drive", country_code: "us" },
  }), true);
  assert.equal(isVerifiedExactAddressResult(location, {
    address: { house_number: "12508", road: "Izaak Walton Drive", country_code: "us" },
  }), false);
  assert.equal(isVerifiedExactAddressResult(location, {
    address: { house_number: "12506", road: "Different Road", country_code: "us" },
  }), false);
  assert.equal(isVerifiedExactAddressResult(location, {
    address: { house_number: "12506", road: "Izaak Walton Drive", country_code: "ca" },
  }), false);
});

test("verified NFAA address fallback does not accept coordinates-only cache entries", async () => {
  const result = await resolveLocationCoordinates({
    address: "23655 FM 306",
    city: "Canyon Lake",
    state: "TX",
    zip: "78133",
  }, {
    skipUncachedGeocoding: true,
    allowCityFallbackWhenAddressPresent: false,
    requireVerifiedAddressMatch: true,
  });
  assert.equal(result, null);
});
