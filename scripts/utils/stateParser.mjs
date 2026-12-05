// scripts/utils/stateParser.mjs

const stateMap = {
  "alabama": "AL", "alaska": "AK", "arizona": "AZ", "arkansas": "AR", "california": "CA",
  "colorado": "CO", "connecticut": "CT", "delaware": "DE", "florida": "FL", "georgia": "GA",
  "hawaii": "HI", "idaho": "ID", "illinois": "IL", "indiana": "IN", "iowa": "IA",
  "kansas": "KS", "kentucky": "KY", "louisiana": "LA", "maine": "ME", "maryland": "MD",
  "massachusetts": "MA", "michigan": "MI", "minnesota": "MN", "mississippi": "MS", "missouri": "MO",
  "montana": "MT", "nebraska": "NE", "nevada": "NV", "new hampshire": "NH", "new jersey": "NJ",
  "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", "ohio": "OH",
  "oklahoma": "OK", "oregon": "OR", "pennsylvania": "PA", "rhode island": "RI", "south carolina": "SC",
  "south dakota": "SD", "tennessee": "TN", "texas": "TX", "utah": "UT", "vermont": "VT",
  "virginia": "VA", "washington": "WA", "west virginia": "WV", "wisconsin": "WI", "wyoming": "WY"
};

/**
 * Standardizes a raw state string down to a clean 2-letter uppercase code.
 * Handles full names, abbreviations, trailing text, and hidden space loops.
 * @param {string} rawState - The uncleaned state input from the scraper
 * @returns {string|null} - 2-letter code (e.g. "CO") or null if invalid
 */
export function normalizeStateCode(rawState) {
  if (!rawState) return null;

  // Clean out non-breaking spaces (\u00A0), multiple gaps, and punctuation markers
  const cleanInput = rawState
    .replace(/[\s\u00A0]+/g, " ")
    .replace(/[.\-_:|]/g, "")
    .trim()
    .toLowerCase();

  // 1. Direct dictionary match for full names (e.g. "colorado" -> "CO")
  if (stateMap[cleanInput]) {
    return stateMap[cleanInput];
  }

  // 2. Fallback check for multi-word or trailing text rows (e.g. "wyoming division")
  for (const [fullName, code] of Object.entries(stateMap)) {
    if (cleanInput.includes(fullName)) {
      return code;
    }
  }

  // 3. Direct abbreviation validator (e.g. "co" -> "CO")
  if (cleanInput.length === 2) {
    const upperAbbr = cleanInput.toUpperCase();
    if (Object.values(stateMap).includes(upperAbbr)) {
      return upperAbbr;
    }
  }

  // Return explicit null if data formatting falls out of geographic boundaries
  return null;
}
