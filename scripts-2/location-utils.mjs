import { fetchNominatim, getGeocodingCoordinates } from "../scripts/utils/geocode.mjs";
import fs from "node:fs/promises";
import path from "node:path";

const coordinateCache = new Map();
const diskCachePath = path.resolve(process.cwd(), "scripts-2", "cache", "geocoding.json");
let diskCachePromise;
async function loadDiskCache() {
  if (!diskCachePromise) diskCachePromise = fs.readFile(diskCachePath, "utf8")
    .then(JSON.parse).catch(error => error.code === "ENOENT" ? {} : Promise.reject(error));
  return diskCachePromise;
}
async function cachedGeocode(key, request, { skipUncached = false, cache = coordinateCache } = {}) {
  if (cache.has(key)) return cache.get(key);
  if (cache === coordinateCache) {
    const stored = await loadDiskCache();
    if (Object.hasOwn(stored, key)) {
      coordinateCache.set(key, stored[key]);
      return stored[key];
    }
  }
  if (skipUncached) return null;
  let coords = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    coords = await request();
    if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) break;
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) {
    cache.set(key, coords);
    if (cache === coordinateCache) {
      const stored = await loadDiskCache();
      stored[key] = coords;
      await fs.mkdir(path.dirname(diskCachePath), { recursive: true });
      await fs.writeFile(diskCachePath, `${JSON.stringify(stored, null, 2)}\n`);
    }
  }
  return coords || null;
}

const pendingCoordinates = new Map();
async function deduplicatedGeocode(key, request, options) {
  if (pendingCoordinates.has(key)) return pendingCoordinates.get(key);
  const pending = cachedGeocode(key, request, options).finally(() => pendingCoordinates.delete(key));
  pendingCoordinates.set(key, pending);
  return pending;
}

export async function resolveLocationCoordinates(location, {
  skipUncachedGeocoding = false,
  allowCityFallbackWhenAddressPresent = true,
  requireVerifiedAddressMatch = false,
  coordinateCache: cache = coordinateCache,
} = {}) {
  const address = typeof location.address === "string" ? location.address.trim() : "";
  const known = location.city && location.state && !/^(tbd|unknown|n\/a)$/i.test(`${location.city} ${location.state}`);
  if (!address && !known) return null;
  if (address) {
    if (requireVerifiedAddressMatch) {
      const verified = await geocodeVerifiedStreetAddress(location, { skipUncachedGeocoding });
      if (verified) return verified;
      if (!allowCityFallbackWhenAddressPresent) return null;
    } else {
      const query = [address, location.city, location.state, "USA"].filter(Boolean).join(", ");
      const key = `address|${query.toLowerCase()}`;
      const coords = await deduplicatedGeocode(key, async () => {
        try {
          const url = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({ q: query, format: "json", limit: "1", countrycodes: "us" })}`;
          const response = await fetchNominatim(url, { headers: { "User-Agent": "ArcheryShootFinderBot/1.0 (contact: admin@archeryshootfinder.com)", Accept: "application/json" } });
          const data = response.ok ? await response.json() : [];
          return data[0]?.lat && data[0]?.lon ? { lat: Number(data[0].lat), lng: Number(data[0].lon) } : null;
        } catch { return null; }
      }, { skipUncached: skipUncachedGeocoding, cache });
      if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lng)) return coords;
    }
  }
  if (!known || (address && !allowCityFallbackWhenAddressPresent)) return null;
  const key = `city|${location.city.trim().toLowerCase()}|${location.state.trim().toLowerCase()}`;
  const coords = await deduplicatedGeocode(key, () => getGeocodingCoordinates(location.city, location.state), { skipUncached: skipUncachedGeocoding, cache });
  return coords;
}

// Resolve locations at the most precise available level: full address, then
// city/state. Unknown locations remain null or are sent to review.
export async function geocodeShootLocations(records, {
  skipUncachedGeocoding = false,
  allowCityFallbackWhenAddressPresent = true,
  requireVerifiedAddressMatch = false,
  coordinateCache = undefined,
} = {}) {
  const ready = [], review = [];
  let processed = 0;
  for (const record of records) {
    const candidate = record.normalizedCandidate;
    const location = candidate?.eventLocation;
    if (!location) { ready.push(record); continue; }
    if (!location.city || !location.state || /^(tbd|unknown|n\/a)$/i.test(`${location.city} ${location.state}`)) {
      candidate.eventLocation = null;
      ready.push(record);
      continue;
    }
    const result = await geocodeVenueLocations([{ location }], {
      skipUncachedGeocoding,
      allowCityFallbackWhenAddressPresent,
      requireVerifiedAddressMatch,
      coordinateCache,
    });
    if (result.review.length) {
      const reason = skipUncachedGeocoding
        ? `Shoot eventLocation has no cached coordinates; uncached preview geocoding was skipped: ${location.city}, ${location.state}`
        : `Shoot eventLocation could not be geocoded: ${location.city}, ${location.state}`;
      review.push({ ...record, status: "needs_review", reasons: [...(record.reasons || []), reason] });
    }
    else {
      candidate.eventLocation = result.ready[0].location;
      if (!record.coordinateEvidence || record.coordinateEvidence.precision === "insufficient") {
        record.coordinateEvidence = location.address
          ? requireVerifiedAddressMatch
            ? { source: "geocoder", precision: "verified_exact_address", approximate: false, reason: "Official event-map coordinates were unavailable; the geocoder result matched the source street number and normalized street name." }
            : { source: skipUncachedGeocoding ? "geocoder_cache" : "geocoder", precision: "address_query_unverified", approximate: null, reason: "The cache does not retain enough result detail to verify street-level precision." }
          : { source: skipUncachedGeocoding ? "geocoder_cache" : "geocoder", precision: "city_state_approximate", approximate: true, reason: "No source street address was available; city/state geocoding was used under the existing location policy." };
      }
      ready.push(record);
    }
    processed++;
    if (processed % 10 === 0 || processed === records.length) console.log(`NASP geocoding event locations: ${processed}/${records.length}`);
  }
  return { ready, review };
}

export async function geocodeVenueLocations(records, {
  skipUncachedGeocoding = false,
  allowCityFallbackWhenAddressPresent = true,
  requireVerifiedAddressMatch = false,
  coordinateCache,
} = {}) {
  const ready = [], review = [];
  let processed = 0;
  for (const record of records) {
    const candidate = record.normalizedCandidate || record;
    const location = candidate.location;
    if (!location) { ready.push(record); continue; }
    if (Number.isFinite(location.lat) && Number.isFinite(location.lng)) { ready.push(record); continue; }
    let coords = await resolveLocationCoordinates(location, {
      skipUncachedGeocoding,
      allowCityFallbackWhenAddressPresent,
      requireVerifiedAddressMatch,
      coordinateCache,
    });
    if (!coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) {
      const reason = skipUncachedGeocoding
        ? "Location has no cached coordinates; uncached preview geocoding was skipped"
        : "Venue location could not be geocoded";
      review.push({ ...record, status: "needs_review", reasons: [...(record.reasons || []), reason] });
      continue;
    }
    location.lat = coords.lat; location.lng = coords.lng;
    ready.push(record);
    processed++;
    if (processed % 10 === 0 || processed === records.length) console.log(`NASP geocoding Venue locations: ${processed}/${records.length}`);
  }
  return { ready, review };
}

function normalizedStreet(value) {
  return String(value || "").toLowerCase()
    .replace(/\bfarm\s+to\s+market(?:\s+road)?\b/g, " fm ")
    .replace(/\b(n|s|e|w)\b/g, (_, direction) => ({ n: "north", s: "south", e: "east", w: "west" })[direction])
    .replace(/\b(st|rd|ave|av|blvd|dr|hwy|ln|ct|pkwy|cir|trl)\b/g, token => ({
      st: "street", rd: "road", ave: "avenue", av: "avenue", blvd: "boulevard", dr: "drive",
      hwy: "highway", ln: "lane", ct: "court", pkwy: "parkway", cir: "circle", trl: "trail",
    })[token])
    .replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

export function isVerifiedExactAddressResult(location, result) {
  const firstAddressLine = String(location?.address || "").split(",")[0].trim();
  const sourceMatch = firstAddressLine.match(/^(\d+[a-z]?(?:-\d+[a-z]?)?)\s+(.+)$/i);
  const returnedAddress = result?.address;
  if (!sourceMatch || !returnedAddress || result?.address?.country_code?.toLowerCase() !== "us") return false;
  const returnedNumber = String(returnedAddress.house_number || "").trim().toLowerCase();
  const returnedRoad = normalizedStreet(returnedAddress.road || returnedAddress.pedestrian || returnedAddress.residential);
  return returnedNumber === sourceMatch[1].toLowerCase() && returnedRoad === normalizedStreet(sourceMatch[2]);
}

async function geocodeVerifiedStreetAddress(location, { skipUncachedGeocoding = false } = {}) {
  if (skipUncachedGeocoding) return null;
  const address = String(location.address || "").trim();
  const query = [address, location.city, location.state, location.zip, "USA"].filter(Boolean).join(", ");
  const url = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({ q: query, format: "json", limit: "1", countrycodes: "us", addressdetails: "1" })}`;
  try {
    const response = await fetchNominatim(url, {
      headers: {
        "User-Agent": "ArcheryShootFinderBot/1.0 (contact: admin@archeryshootfinder.com)",
        Accept: "application/json",
      },
    });
    if (!response.ok) return null;
    const results = await response.json();
    const result = Array.isArray(results) ? results[0] : null;
    if (!result || !isVerifiedExactAddressResult(location, result)) return null;
    const lat = Number(result.lat);
    const lng = Number(result.lon);
    return Number.isFinite(lat) && lat >= -90 && lat <= 90 && Number.isFinite(lng) && lng >= -180 && lng <= 180
      ? { lat, lng }
      : null;
  } catch {
    return null;
  }
}
