/**
 * Geocode a US city + state via OpenStreetMap Nominatim.
 * Returns { lat, lng } or null.
 *
 * Nominatim batch previews are throttled to 4 requests/minute, with an identifiable User-Agent.
 * https://operations.osmfoundation.org/policies/nominatim/
 */
let lastRequestAt = 0;
let rateLimited = false;
export async function waitForNominatimSlot() {
  const waitMs = Math.max(0, 15000 - (Date.now() - lastRequestAt));
  if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
  lastRequestAt = Date.now();
}

export async function fetchNominatim(url, options) {
  if (rateLimited) return new Response("Nominatim rate limited this preview; skipping further geocoding requests.", { status: 429 });
  await waitForNominatimSlot();
  const response = await fetch(url, options);
  if (response.status === 429) rateLimited = true;
  return response;
}

export async function getGeocodingCoordinates(city, state) {
  if (!city || !state) return null;

  try {
    const cleanCity = String(city).trim();
    const cleanState = String(state).trim();
    if (!cleanCity || !cleanState) return null;

    // Correct Nominatim search endpoint (structured query preferred for city/state)
    const params = new URLSearchParams({
      city: cleanCity,
      state: cleanState,
      country: "USA",
      format: "json",
      limit: "1",
    });

    const url = `https://nominatim.openstreetmap.org/search?${params.toString()}`;

    const response = await fetchNominatim(url, {
      method: "GET",
      headers: {
        // Required by Nominatim policy — must identify the app
        "User-Agent": "ArcheryShootFinderBot/1.0 (contact: admin@archeryshootfinder.com)",
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      // 429 = rate limit; surface it clearly
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json();

    if (Array.isArray(data) && data.length > 0 && data[0].lat && data[0].lon) {
      return {
        lat: parseFloat(data[0].lat),
        lng: parseFloat(data[0].lon),
      };
    }

    // Structured query sometimes fails on odd city names; fall back to free-form
    const freeParams = new URLSearchParams({
      q: `${cleanCity}, ${cleanState}, USA`,
      format: "json",
      limit: "1",
      countrycodes: "us",
    });
    const freeUrl = `https://nominatim.openstreetmap.org/search?${freeParams.toString()}`;

    const freeRes = await fetchNominatim(freeUrl, {
      method: "GET",
      headers: {
        "User-Agent": "ArcheryShootFinderBot/1.0 (contact: admin@archeryshootfinder.com)",
        Accept: "application/json",
      },
    });

    if (!freeRes.ok) {
      throw new Error(`HTTP ${freeRes.status}: ${freeRes.statusText}`);
    }

    const freeData = await freeRes.json();
    if (Array.isArray(freeData) && freeData.length > 0 && freeData[0].lat && freeData[0].lon) {
      return {
        lat: parseFloat(freeData[0].lat),
        lng: parseFloat(freeData[0].lon),
      };
    }

    return null;
  } catch (error) {
    console.error(
      `❌ Geocoding utility failed for ${city}, ${state}:`,
      error.message
    );
    return null;
  }
}
