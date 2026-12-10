import "dotenv/config";
import puppeteer from "puppeteer";
import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { load } from "cheerio";
import { structuralId, structuralShootId, structuralVenueId, insertOnly, assignMultiLocationIds } from "../../insert-only.mjs";
import { localDateOnly } from "../../shoot-expiration.mjs";
import { fileURLToPath } from "node:url";
import ShootV2Schema from "../../models/ShootV2Schema.mjs";
import VenueV2Schema from "../../models/VenueV2Schema.mjs";
import { SCRAPER_DATABASE_NAME } from "../../database-config.mjs";
import { geocodeShootLocations } from "../../location-utils.mjs";
import { applyEventClassification, moveInvalidCandidatesToReview } from "../../candidate-validator.mjs";
import { processShootCollections } from "../../shoot-processing.mjs";

const SOURCE_URL = "https://coloradobowhunting.org/All-Events";
const REPORT_DIR = path.resolve(process.cwd(), "scripts-2", "review_log");
const clean = (value) => String(value ?? "").replace(/[\s\u00a0]+/g, " ").trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dateOnly = (value) => {
  if (!value) return null;
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) {
    const parsed = new Date(`${match[1]}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === match[1] ? match[1] : null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
};

function parseLocation(item) {
  const raw = clean(item.location || item.place || "");
  const match = raw.match(/^(.+?),?\s+([A-Z]{2})$/);
  const beforeCity = match?.[1]?.split(",").map(part => part.trim()).filter(Boolean) || [];
  return { raw, name: beforeCity.length > 1 ? beforeCity.slice(0, -1).join(", ") : null, city: beforeCity.at(-1) || "", state: match?.[2] || "" };
}

const normalizeMatchText = value => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function resolveCbaDetailUrl(item, links = []) {
  const candidates = [item?.url, ...links.filter(link => String(link.eventId) === String(item?.id)
    && normalizeMatchText(link.text) === normalizeMatchText(item?.title)).map(link => link.href)];
  for (const value of candidates) {
    try {
      const url = new URL(value, SOURCE_URL);
      const match = url.pathname.match(/^\/events\/(\d+)\/[^/]+\/?$/i);
      if (["coloradobowhunting.org", "www.coloradobowhunting.org"].includes(url.hostname.toLowerCase())
        && match && String(match[1]) === String(item?.id)) return url.href;
    } catch { /* Invalid links are ignored. */ }
  }
  return null;
}

// CBA's calendar API often points to an external organizer page instead of
// including its own detail URL. Use the established internal route only as a
// fetch candidate; enrichCbaEventItems accepts it only after title/date
// corroboration from the fetched CBA page.
export function cbaDetailUrlCandidate(item) {
  const id = clean(item?.id || item?.eventId || item?.uid);
  const title = clean(item?.title || item?.name);
  if (!/^\d+$/.test(id) || !title) return null;
  const titleSlug = title.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
  return titleSlug ? `https://coloradobowhunting.org/events/${id}/${titleSlug}` : null;
}

const parseDetailDate = value => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
};

export function parseCbaEventDetail(html) {
  const $ = load(html);
  const title = clean($("h1").first().text());
  const bodyText = $("body").html().replace(/<\/(?:p|div|h[1-6]|li|br|section|article)>/gi, "\n").replace(/<br\s*\/?\s*>/gi, "\n");
  const readableText = load(`<body>${bodyText}</body>`)("body").text().replace(/\r/g, "");
  const datePattern = /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+\d{4}\b/g;
  const dateLine = readableText.split("\n").find(line => [...line.matchAll(datePattern)].length > 0) || "";
  const dates = [...dateLine.matchAll(datePattern)].map(match => parseDetailDate(match[0]));
  const labeled = label => readableText.match(new RegExp(`(?:^|\\n)\\s*(?:${label}):\\s*([^\\n]+)`, "i"))?.[1]?.trim() || null;
  return {
    title: title || null,
    startDate: dates[0] || null,
    endDate: dates[1] || dates[0] || null,
    location: labeled("Location"),
    organizer: labeled("Organizer|Hosted by|Host"),
    cbaSanctionConfirmed: /\b(?:sanctioned by CBA|CBA sanctioned|Colorado Bowhunters Association sanctioned)\b/i.test(readableText),
  };
}

const parseOrdinalDate = value => {
  const normalized = String(value || "").replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, "$1");
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
};

/** Parse only the linked No Limits league page when its event title corroborates. */
export function parseNoLimitsLeaguePage(html, homepageHtml, item) {
  const $ = load(html);
  const bodyHtml = ($("body").html() || "").replace(/<\/(?:p|div|h[1-6]|li|br|section|article)>/gi, "\n").replace(/<br\s*\/?\s*>/gi, "\n");
  const text = clean(load(`<body>${bodyHtml}</body>`)("body").text());
  const normalizedTitle = normalizeMatchText(item?.title);
  const leagueName = normalizedTitle.includes("spot league") ? "Spot League"
    : normalizedTitle.includes("3d league") ? "3D League" : null;
  if (!leagueName || !normalizeMatchText(text).includes(normalizeMatchText(leagueName))) return null;
  const addressMatch = text.match(/(?:^|[\s,])(\d{1,5}\s+[A-Za-z0-9. -]+),\s*Denver,\s*CO\s+(\d{5})(?:-\d{4})?\b/i);
  if (!addressMatch) return null;
  const pageTitle = clean($("title").first().text());
  if (!/no limits archery/i.test(pageTitle) && !/no limits archery/i.test(text)) return null;
  const homepageText = clean(load(homepageHtml || "")("body").text());
  const closureMatch = homepageText.match(/\bclosing on\s+([A-Z][a-z]+\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4})/i);
  return {
    organizer: "No Limits Archery",
    eventProgram: leagueName,
    siteName: "No Limits Archery",
    address: addressMatch[1],
    city: "Denver",
    state: "CO",
    zip: addressMatch[2],
    closureDate: closureMatch ? parseOrdinalDate(closureMatch[1]) : null,
  };
}

export async function enrichCbaEventItems(items, links, fetchDetail, fetchOrganizerPage = null) {
  const output = [];
  for (const item of items) {
    const detailUrl = resolveCbaDetailUrl(item, links) || cbaDetailUrlCandidate(item);
    let organizerEvidence = null;
    let organizerPageStatus = "unavailable";
    const externalUrl = (() => {
      try {
        const url = new URL(item?.url);
        return ["http:", "https:"].includes(url.protocol) && !["coloradobowhunting.org", "www.coloradobowhunting.org"].includes(url.hostname.toLowerCase()) ? url.href : null;
      } catch { return null; }
    })();
    if (externalUrl && fetchOrganizerPage) {
      try {
        const response = await fetchOrganizerPage(externalUrl);
        const pageHtml = typeof response === "string" ? response : response?.html;
        if (!pageHtml) throw new Error("Organizer page returned no HTML");
        const host = new URL(externalUrl).hostname.toLowerCase();
        organizerEvidence = ["nolimitsarchery.com", "www.nolimitsarchery.com"].includes(host)
          ? parseNoLimitsLeaguePage(pageHtml, response?.homepageHtml, item)
          : null;
        organizerPageStatus = organizerEvidence ? "verified" : "unmatched";
      } catch { organizerPageStatus = "failed"; }
    }
    if (!detailUrl) {
      output.push({ ...item, detailStatus: "unavailable", organizerPageStatus, organizerEvidence });
      continue;
    }
    try {
      const detail = parseCbaEventDetail(await fetchDetail(detailUrl));
      const summaryStart = dateOnly(item.start), summaryEnd = dateOnly(item.end);
      const datesMatch = detail.startDate && detail.endDate && summaryStart && summaryEnd
        && detail.startDate <= summaryStart && detail.endDate >= summaryEnd;
      const verified = normalizeMatchText(detail.title) === normalizeMatchText(item.title) && datesMatch;
      output.push(verified ? {
        ...item,
        title: detail.title || item.title,
        ...(detail.startDate === summaryStart && detail.endDate === summaryEnd ? { start: detail.startDate, end: detail.endDate } : {}),
        detailUrl,
        detailStatus: "verified",
        detailLocation: detail.location,
        detailOrganizer: detail.organizer,
        detailSanctionConfirmed: detail.cbaSanctionConfirmed,
        organizerPageStatus,
        organizerEvidence,
        detailUrl,
      } : { ...item, detailUrl, detailStatus: "mismatch", organizerPageStatus, organizerEvidence });
    } catch { output.push({ ...item, detailUrl, detailStatus: "failed", organizerPageStatus, organizerEvidence }); }
  }
  return output;
}

export function cbaNonShootReason(title) {
  const value = normalizeMatchText(title);
  if (/\bcba board (?:of directors )?meeting\b/.test(value)) return "Administrative CBA board meeting is not a Shoot";
  if (/\bapplication deadline\b/.test(value)) return "Administrative application deadline is not a Shoot";
  if (/\b(?:archery )?(?:(?:elk|deer|bear|antelope|turkey) )?season\b/.test(value)) return "Hunting season date range is not a Shoot";
  return null;
}

export function normalizeCbaEvents(payload, { now = new Date() } = {}) {
  const candidates = [], reviewRecords = [];
  const discardedRecords = [];
  const items = Array.isArray(payload) ? payload : [];
  for (const [index, item] of items.entries()) {
    const title = clean(item.title || item.name);
    const nonShootReason = cbaNonShootReason(title);
    if (nonShootReason) {
      discardedRecords.push({ status: "discarded", sourceUrl: SOURCE_URL, sourceId: clean(item.id) || null, reasons: [nonShootReason] });
      continue;
    }
    const startDate = dateOnly(item.start || item.startDate || item.date);
    const endDate = dateOnly(item.end || item.endDate) || startDate;
    const sourceId = clean(item.id || item.eventId || item.uid) || null;
    if (!title) {
      discardedRecords.push({
        status: "discarded", sourceUrl: SOURCE_URL, sourceId,
        reasons: ["Missing event title"], raw: item,
      });
      continue;
    }
    if (!startDate) {
      reviewRecords.push({ status: "needs_review", sourceUrl: SOURCE_URL, sourceId, reasons: ["Missing or unparseable event date"], raw: item, normalizedCandidate: { isVerified: false, shootId: null, sname: title, venueId: null, date: null, endDate: null, isDestination: false, eventLocation: null, group: null, sanctioningAssociationIds: [], source: { name: "Colorado Bowhunters Association All Events", url: SOURCE_URL, externalId: sourceId, relatedUrls: [], lastSeenAt: now } } });
      continue;
    }
    const location = parseLocation(item);
    const organizerEvidence = item.organizerEvidence || null;
    const scheduleConflictsWithClosure = Boolean(organizerEvidence?.closureDate && startDate > organizerEvidence.closureDate);
    const host = scheduleConflictsWithClosure ? "" : clean(item.detailOrganizer || item.organizer || item.host || item.hostName || organizerEvidence?.organizer);
    const reasons = [];
    if (["failed", "mismatch"].includes(item.detailStatus)) reasons.push(`Linked CBA event detail could not be verified (${item.detailStatus})`);
    if (item.organizerPageStatus === "failed") reasons.push("Linked organizer page could not be fetched");
    if (item.organizerPageStatus === "unmatched") reasons.push("Linked external page did not corroborate this event or its location");
    if (scheduleConflictsWithClosure) reasons.push(`Linked organizer source reports closure on ${organizerEvidence.closureDate}, before this scheduled occurrence; confirm whether it was moved or canceled`);
    if (!sourceId) reasons.push("Source row does not expose a stable event ID");
    if (!host) reasons.push(scheduleConflictsWithClosure
      ? "Organizer identity is known, but the source reports it closed before this occurrence"
      : "Source listing does not identify an organizing Venue");
    const venueName = host;
    const venueId = structuralVenueId(venueName, location.city || "", location.state || "");
    const shootCandidate = {
      isVerified: false, shootId: venueId ? structuralId(title || "Event", startDate, venueId) : null,
      sname: title,
      venueId,
      date: startDate,
      endDate,
      isDestination: false,
      isLeague: false,
      group: null,
      // Calendar appearance alone does not establish an event sanction.
      sanctioningAssociationIds: [],
      ...(item.detailSanctionConfirmed === true ? { classificationEvidence: { officialStateAssociation: true } } : {}),
      source: { name: "Colorado Bowhunters Association All Events", url: SOURCE_URL, externalId: sourceId, relatedUrls: [...new Set([item.detailUrl, organizerEvidence ? item.url : null].filter(Boolean))], lastSeenAt: now },
    };
    const detailLocation = parseLocation({ location: item.detailLocation || "" });
    const address = typeof item.address === "string" ? item.address.trim() : "";
    const city = typeof item.detailCity === "string" ? item.detailCity.trim() : detailLocation.city || (typeof item.city === "string" ? item.city.trim() : location.city);
    const state = typeof item.detailState === "string" ? item.detailState.trim() : detailLocation.state || (typeof item.state === "string" ? item.state.trim() : location.state);
    if ((address || location.raw) && (!city || !state)) reasons.push("Provided physical event location lacks an unambiguous city and state");
    const coordinate = (value) => {
      if (value == null || String(value).trim() === "") return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    };
    if (scheduleConflictsWithClosure) {
      // The historic organizer address cannot be assumed to be the site of a
      // future occurrence after the organizer reports closing.
      shootCandidate.eventLocation = null;
    } else if (organizerEvidence) {
      shootCandidate.eventLocation = {
        name: organizerEvidence.siteName,
        address: organizerEvidence.address,
        city: organizerEvidence.city,
        state: organizerEvidence.state,
        zip: organizerEvidence.zip,
        lat: null,
        lng: null,
      };
    } else if (address) {
      shootCandidate.eventLocation = {
        name: clean(item.locationName || item.siteName || detailLocation.name || location.name) || null,
        address,
        city: city || null,
        state: state || null,
        zip: clean(item.zip || item.postalCode) || null,
        lat: coordinate(item.lat),
        lng: coordinate(item.lng),
      };
    } else if (city && state) {
      shootCandidate.eventLocation = {
        name: clean(item.locationName || item.siteName || detailLocation.name || location.name) || null,
        address: null,
        city: city.trim(),
        state: state.trim(),
        zip: clean(item.zip || item.postalCode) || null,
        lat: coordinate(item.cityLat),
        lng: coordinate(item.cityLng),
      };
    } else {
      shootCandidate.eventLocation = null;
    }
    if (shootCandidate.eventLocation && (!shootCandidate.eventLocation.city || !shootCandidate.eventLocation.state)) reasons.push("Physical event location lacks a source-confirmed city and state");
    const normalizedCandidate = shootCandidate;
    if (!normalizedCandidate.venueId) reasons.push("Venue name, city, and state are required to derive venueId");
    if (!normalizedCandidate.shootId) reasons.push("Event name, date, and venueId are required to derive shootId");
    candidates.push({
      status: reasons.length ? "needs_review" : "valid", reasons, normalizedCandidate,
      hostName: host || organizerEvidence?.organizer || item.detailOrganizer || null,
      rawLocation: location.raw || organizerEvidence?.address || null,
      detailUrl: item.detailUrl || null,
      detailStatus: item.detailStatus || "unavailable",
      organizerUrl: organizerEvidence ? item.url : null,
      organizerPageStatus: item.organizerPageStatus || "unavailable",
      organizerEvidence,
    });
  }
  return { candidates, reviewRecords, discardedRecords };
}

async function fetchCalendarData() {
  const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"] });
  try {
    const page = await browser.newPage();
    let payload = null;
    page.on("response", async (response) => {
      if (!response.url().includes("eventsJSON.cfm")) return;
      try {
        const json = await response.json();
        if (Array.isArray(json)) payload = json;
      } catch { /* Ignore unrelated response bodies. */ }
    });
    await page.goto(SOURCE_URL, { waitUntil: "networkidle2", timeout: 45000 });
    await sleep(2500);
    if (!payload) throw new Error("Official calendar did not return its eventsJSON.cfm payload");
    const links = await page.$$eval("a[href]", anchors => anchors.map(anchor => {
      const match = anchor.href.match(/\/events\/(\d+)\/[^/]+\/?$/i);
      return match ? { href: anchor.href, eventId: match[1], text: anchor.innerText.trim() } : null;
    }).filter(Boolean));
    const sitemap = await page.goto("https://coloradobowhunting.org/sitemap.cfm", { waitUntil: "domcontentloaded", timeout: 30000 });
    if (sitemap?.ok()) links.push(...await page.$$eval("a[href]", anchors => anchors.map(anchor => {
      const match = anchor.href.match(/\/events\/(\d+)\/[^/]+\/?$/i);
      return match ? { href: anchor.href, eventId: match[1], text: anchor.innerText.trim() } : null;
    }).filter(Boolean)));
    return { payload, links };
  } finally {
    await browser.close();
  }
}

async function writeReports(report) {
  await fs.mkdir(REPORT_DIR, { recursive: true });
  const stamp = report.runTimestamp.replace(/[:.]/g, "-");
  const jsonPath = path.join(REPORT_DIR, "cba-events-review-" + stamp + ".json");
  const csvPath = path.join(REPORT_DIR, "cba-events-review-" + stamp + ".csv");
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
  const rows = [...report.reviewRecords, ...report.discardedRecords];
  const headers = ["status", "sourceUrl", "sourceId", "reasons", "detailUrl", "detailStatus", "organizerUrl", "organizerPageStatus", "organizerEvidence", "rawLocation", "normalizedCandidate", "raw"];
  const quote = (value) => "\"" + String(typeof value === "string" ? value : JSON.stringify(value ?? "")).replace(/"/g, "\"\"") + "\"";
  const csvRows = rows.map((row) => headers.map((key) => {
    if (key === "sourceId") return quote(row.normalizedCandidate?.source?.externalId || row.sourceId);
    if (key === "sourceUrl") return quote(row.normalizedCandidate?.source?.url || row.sourceUrl);
    return quote(row[key]);
  }).join(","));
  await fs.writeFile(csvPath, [headers.map(quote).join(","), ...csvRows].join("\r\n") + "\r\n");
  return { jsonPath, csvPath };
}

async function verifyApplyTarget() {
  if (SCRAPER_DATABASE_NAME !== "ASFinder-Dev") {
    throw new Error("CBA writes are restricted to ASFinder-Dev; configured target is " + SCRAPER_DATABASE_NAME);
  }
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required with --apply");
  await mongoose.connect(process.env.MONGODB_URI, { dbName: "ASFinder-Dev" });
  return {
    Shoot: mongoose.models.CBAShootV2 || mongoose.model("CBAShootV2", ShootV2Schema),
    Venue: mongoose.models.CBAVenueV2 || mongoose.model("CBAVenueV2", VenueV2Schema),
  };
}

export async function scrapeCbaEvents({ applyRequested = process.argv.includes("--apply") } = {}) {
  const { payload, links } = await fetchCalendarData();
  const organizerPageCache = new Map();
  const cbaDetailPageCache = new Map();
  const enrichedPayload = await enrichCbaEventItems(payload, links, async url => {
    if (cbaDetailPageCache.has(url)) return cbaDetailPageCache.get(url);
    const response = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 CBA-V2-Scraper" } });
    if (!response.ok) throw new Error(`CBA event detail returned HTTP ${response.status}`);
    const html = await response.text();
    cbaDetailPageCache.set(url, html);
    return html;
  }, async url => {
    if (organizerPageCache.has(url)) return organizerPageCache.get(url);
    const pageResponse = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 CBA-V2-Scraper" } });
    if (!pageResponse.ok) throw new Error(`CBA linked organizer page returned HTTP ${pageResponse.status}`);
    const html = await pageResponse.text();
    let homepageHtml = "";
    if (["nolimitsarchery.com", "www.nolimitsarchery.com"].includes(new URL(url).hostname.toLowerCase())) {
      const homepage = await fetch(new URL("/", url), { headers: { "User-Agent": "Mozilla/5.0 CBA-V2-Scraper" } });
      if (homepage.ok) homepageHtml = await homepage.text();
    }
    const result = { html, homepageHtml };
    organizerPageCache.set(url, result);
    return result;
  });
  const normalized = normalizeCbaEvents(enrichedPayload);
  for (const record of [...normalized.candidates, ...normalized.reviewRecords]) {
    if (record.normalizedCandidate) applyEventClassification(record.normalizedCandidate);
  }
  const candidates = normalized.candidates;
  const today = localDateOnly();
  const active = candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) >= today);
  const expired = candidates.filter(({ normalizedCandidate }) => (normalizedCandidate.endDate || normalizedCandidate.date) < today)
    .map((record) => ({ ...record, status: "discarded", reasons: ["Event has ended"] }));
  const reviewRecords = [...normalized.reviewRecords, ...active.filter((record) => record.status !== "valid")];
  let validRecords = active.filter((record) => record.status === "valid" && record.normalizedCandidate.venueId);
  const located = await geocodeShootLocations(validRecords);
  validRecords.splice(0, validRecords.length, ...located.ready);
  reviewRecords.push(...located.review, ...assignMultiLocationIds(validRecords));
  moveInvalidCandidatesToReview(validRecords, "Shoot", reviewRecords);
  const additionalReview = active.filter((record) => record.status === "valid" && !record.normalizedCandidate.venueId)
    .map((record) => ({ ...record, status: "needs_review", reasons: ["Missing organizing Venue"] }));
  reviewRecords.push(...additionalReview);
  const processed = processShootCollections(validRecords, reviewRecords);
  validRecords = processed.validRecords;
  reviewRecords.splice(0, reviewRecords.length, ...processed.reviewRecords);
  let written = 0;
  if (applyRequested && validRecords.length) {
    const { Shoot, Venue } = await verifyApplyTarget();
    try {
      for (const { normalizedCandidate, hostName } of validRecords) {
        const venue = await Venue.findOne({ venueId: normalizedCandidate.venueId }).lean();
        if (!venue) {
          const rejected = validRecords.find(record => record.normalizedCandidate === normalizedCandidate);
          if (rejected) {
            rejected.status = "needs_review";
            rejected.reasons = [...(rejected.reasons || []), "Canonical host Venue and its own location must be source-confirmed before applying this Shoot"];
          }
          continue;
        }
        const result = await insertOnly(Shoot, { shootId: normalizedCandidate.shootId }, normalizedCandidate, "Shoot");
        if (result.inserted) written++;
      }
    } finally {
      await mongoose.disconnect();
    }
  }
  if (applyRequested) {
    const rejected = validRecords.filter(record => record.status !== "valid");
    validRecords.splice(0, validRecords.length, ...validRecords.filter(record => record.status === "valid"));
    reviewRecords.push(...rejected);
  }
  const runTimestamp = new Date().toISOString();
  const discardedRecords = [...normalized.discardedRecords, ...expired, ...processed.expiredRecords];
  const sourceEvidenceCounts = {
    cbaDetailPagesVerified: enrichedPayload.filter(item => item.detailStatus === "verified").length,
    linkedOrganizerPagesVerified: enrichedPayload.filter(item => item.organizerPageStatus === "verified").length,
    activeOccurrencesAfterOrganizerClosure: enrichedPayload.filter(item => item.organizerEvidence?.closureDate
      && dateOnly(item.end || item.start) >= today && dateOnly(item.start) > item.organizerEvidence.closureDate).length,
  };
  const report = {
    scraperName: "CBA-Events-V2", sourceUrl: SOURCE_URL, runTimestamp,
    databaseTarget: "ASFinder-Dev", apply: applyRequested,
    counts: { scanned: candidates.length + normalized.reviewRecords.length + normalized.discardedRecords.length, valid: validRecords.length, needsReview: reviewRecords.length, destinationReview: processed.destinationReviewRecords.length, discarded: discardedRecords.length, expired: expired.length + processed.expiredRecords.length, nonShootExcluded: normalized.discardedRecords.filter(record => record.reasons?.[0]?.includes("is not a Shoot")).length, ...sourceEvidenceCounts, written },
    validRecords: validRecords.map((record) => record.normalizedCandidate), reviewRecords, destinationReviewRecords: processed.destinationReviewRecords, discardedRecords,
  };
  const reports = await writeReports(report);
  console.log(JSON.stringify({ ...report.counts, reports, databaseTarget: report.databaseTarget, apply: report.apply }, null, 2));
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  scrapeCbaEvents().catch((error) => { console.error("CBA V2 scraper failed: " + error.message); process.exitCode = 1; });
}
