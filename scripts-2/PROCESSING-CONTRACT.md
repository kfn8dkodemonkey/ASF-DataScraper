# V2 Data Processing Contract

This document describes the implemented V2 interface shared by the source
scrapers. Scrapers fetch source pages and extract source-specific facts. Shared
processors normalize candidates, classify Shoots, calculate deterministic IDs,
validate records, and route incomplete or conflicting candidates to review.

## Processing interface

Shoot adapters pass source-adapted candidates and temporary, source-confirmed
classification evidence to `processShootCandidate`. Venue adapters use
`processVenueCandidate`.

```js
const result = processShootCandidate(sourceAdaptedCandidate, {
  classificationEvidence: { /* temporary evidence supported by the source */ },
});

if (result.status === "ready") validCandidates.push(result.candidate);
else reviewRecords.push({
  status: result.status,
  reasons: result.reasons,
  normalizedCandidate: result.candidate,
});

if (result.reviewFlags.length) {
  // Classification review is separate from structural validation.
  classificationReviewRecords.push({
    candidate: result.candidate,
    flags: result.reviewFlags,
  });
}

const venueResult = processVenueCandidate(sourceConfirmedVenueCandidate);
```

## Data relationships

- A Shoot has exactly one organizer: `venueId` XOR `associationId`.
- `venueId` references the organizing Venue. `associationId` references the
  organizing Association by its canonical `AssocID`.
- `sanctioningAssociationIds` records confirmed sanctioning relationships. It
  does not identify the organizer.
- Optional `group` metadata links a Shoot to a canonical ShootGroup. The group
  owner does not identify the Shoot organizer or prove that the owner
  Association sanctioned the Shoot.
- Flat `eventLocation` describes the physical event site and is independent of
  the organizer. Never derive an organizer from the event location, a
  sanctioning relationship, or ShootGroup ownership.
- A Venue represents an organization or business at one physical location.
  Separate branches or facilities at distinct physical locations remain
  separate Venue records. Venue `location` describes that Venue's location;
  it is not a Shoot's `eventLocation`.
- Associations store at most one `rulesUrl`: an official HTTPS webpage that
  lists or links to the Association's rules. It points to the landing page, not
  a PDF/document, rule title, version, or list of individual rulebooks. Use
  `null` when no official page has been verified. Unverified URLs are routed to
  Association review. `ruleBooks` is not part of the V2 Association contract;
  existing records require a separately approved, guarded migration before
  that field is removed.

## Deterministic IDs

ID text is Unicode-normalized, trimmed, lowercased, and stripped of characters
outside `a-z` and `0-9` by the shared structural ID utility.

- `venueId` is the cleaned Venue `vname` + city + state. All three identity
  fields must be source-confirmed, and city/state cannot be placeholders such
  as TBD or unknown. The Venue location must describe one physical location.
  Do not fabricate a name, city, state, or alternate identity to avoid a
  collision; unresolved identities go to review.
- A Venue-organized Shoot keeps the established formula: cleaned `sname` + ISO
  start date + `venueId`.
- An Association-organized Shoot uses cleaned `sname` + ISO start date + the
  reserved `::association::` namespace + cleaned canonical `associationId`.
  The namespace keeps Venue and Association organizer IDs distinct.
- When the same event name, date, and organizer have distinct physical
  locations, the shared ID assignment may append a positive integer directly
  to each `shootId`. The suffix is part of the ID, not a separate field.
- Duplicate review compares event name, date, typed organizer identity, and
  normalized physical event location, including its name. Identical locations
  are duplicates; distinct locations may be retained as separate occurrences.

Source event IDs are kept in source metadata when available. They do not
replace the deterministic `shootId` formula.

## Normalization, classification, and validation

`processShootCandidate` and `processVenueCandidate` normalize supported text,
defaults, and relationship fields before validation. The Shoot schema retains
the existing `sname` field. Dates use `YYYY-MM-DD`; `endDate` cannot precede
`date`. `durationDays` counts inclusive calendar days and is informational.

The shared event classifier uses priority **Destination → Regional → State →
Local**:

1. **Destination** requires either a confirmed relationship to an approved
   canonical Destination ShootGroup or a verified match in
   `destination-allowlist.mjs`. Standalone matching requires the configured
   identity, official event detail URL, stable source event ID, and title or
   program corroboration. A series, national Association, title keyword, fee,
   duration, or site type alone does not qualify.
2. **Regional** requires source-supported Regional/Sectional evidence or a
   recognized multi-state circuit.
3. **State** requires an established State title, event-level State evidence,
   or an official state Association signal.
4. **Local** is the default when higher-tier evidence is absent.

`isDestination` is always derived as `eventType === "destination"`. An
unrecognized major-event signal may receive a transient Destination review
flag while retaining its otherwise-supported classification; that flag alone
does not make a structurally valid Shoot invalid. Temporary evidence and
review flags are excluded from persisted Shoot documents.

Validation uses `candidate-validator.mjs` and the strict schemas in
`scripts-2/models/`. Shoots must have exactly one valid organizer, canonical
Association references, supported event type, consistent Destination flag,
valid dates, and a deterministic ID. New Shoots set `isVerified: false`; Venue
records set `isClaimed: false` and do not use `isVerified`.

The schemas define the persisted field boundary:

- Shoots use `sname`, `shootId`, `date`, optional `endDate`, `eventType`,
  informational `durationDays`, `isDestination`, `isVerified`, Boolean
  `isLeague`, optional `description`, `shootType`, `shootFormat`, `entryFee`,
  `registrationUrl`, optional occurrence-specific `schedule`, flat
  `eventLocation`, optional `group`, canonical
  Association arrays, and source metadata. `shootType` describes archery
  disciplines; `shootFormat` describes a specific round or shooting format.
  Neither is a synonym for the geographic/event classification `eventType`.
  Optional text fields are omitted when unavailable; registration links must be
  credential-free HTTPS URLs explicitly supplied as official event links.
- `schedule` is an optional array of occurrence-specific entries. Each entry
  has a required descriptive `label`, optional ISO `date` when established,
  and optional local `startTime` and `endTime` in `HH:mm`; at least one valid
  time is required. Multiple entries may describe sessions on one day or
  schedules spanning multiple days. Times use the event's local clock; do not
  infer a timezone, date, or missing endpoint. Preserve source qualifiers
  such as alternative dates and optional sessions in labels or description.
- Shoot event amenities remain unsupported. Venue `amenities` is facility-
  level data and must not be used for Shoot occurrences.
- Venues use `venueId`, `vname`, `isClaimed`, `venueType`, one flat physical
  `location`, contact information, Venue-level sanctioning Associations,
  source-confirmed `rangeType` and `amenities`, and source metadata. Allowed
  `venueType` values are Club, Pro Shop, Range, and Sporting Goods Store;
  allowed `rangeType` values are Indoor, Outdoor Target, Outdoor Field, and 3D.
- Associations are identified by canonical `AssocID`. ShootGroups are
  identified by `groupId`; `ownerAssociationId` is optional and describes
  program ownership, not Shoot organizer or sanctioning.

## Description and structured-field processing

`description` is the individual Shoot's narrative explanation. Extract facts
that are explicitly published and supported by an existing Shoot field into
that field, then validate the extracted value before removing redundant
wording from the description. Remove only information fully represented by a
validated structured value; retain narrative and source details that have no
existing structured field. Keeping a permanent copy of the original scraped
description is not required.

Do not force a value into a field with different semantics. For example, a
published late-registration surcharge is not the individual Shoot's base
`entryFee`; retain it in the description unless a separately approved field
supports it. Event amenities remain narrative because they do not have a Shoot
field. Never remove description content merely because it resembles a field
value if extraction was absent, ambiguous, or failed validation.

Schedule clauses may be removed from a Shoot description only when every
published activity, time, established date, and qualifier in that clause is
represented by schedule entries that pass V2 validation. Relative times,
ambiguous date mappings, and unsupported qualifiers remain in the description.

## Source details, location, and provenance

When a source listing links to an individual event page, the scraper must
retrieve it before finalizing the candidate. Prefer confirmed detail-page
title, dates, organizer, physical site, address, city/state/ZIP, contacts,
cancellation state, and linked stops over summary data. Keep organizer and
physical site distinct. Record fetch/parse status and the detail URL in review
output; failed or ambiguous retrieval remains reviewable.

`eventLocation` and Venue `location` are each one flat location object or
`null`. Preserve source-provided address and site name; use `null` for unknown
optional fields and never invent a site name or organizer. Coordinates must
have a defensible source and precision:

1. Prefer valid coordinates in the official event-specific map or source
location record.
2. Otherwise use verified exact-address geocoding when a street address is
   available.
3. Use lower-precision city/state geocoding only when the approved location
   policy permits it. Do not substitute a city centroid for a supplied street
   address without that permission.

Never use organizing Venue coordinates as Shoot event coordinates. When a
known location cannot be assigned valid coordinates at permitted precision,
route it to review. When the source supplies no usable location, retain
`eventLocation: null` only where the candidate otherwise meets the contract;
otherwise route it to review. Temporary coordinate provenance may be included
in preview/review output but not added to strict Shoot documents unless the
schema explicitly approves it.

Each Shoot is one actual occurrence. A multi-stop event has a distinct Shoot
per stop. A nationwide League or Series is a ShootGroup, not one Shoot at an
Association headquarters; create local Shoot records only for actual source-
listed occurrences.

## Review and persistence

Candidates missing source-confirmed identity, organizer, required fields,
catalog references, or sufficiently supported coordinates go to review with
reasons. Do not invent information to make them valid. Venue and Shoot
eligibility are independent: a valid Venue can proceed even when its related
Shoot needs review.

Normal scraper persistence is **insert-only**. Existing Shoots and Venues are
not refreshed or overwritten; source differences are reported for review.
Reviewed candidates pass through the same classifier, validation, catalog
checks, duplicate checks, and insert-only writer before insertion. A separately
approved correction may update only explicitly authorized fields using a
scoped filter and expected-current-value checks; this exception does not make
scraper runs an upsert workflow. Never delete historical records because an
event has expired. Public listing expiry is determined by `endDate`, or `date`
when `endDate` is absent.

### Venue ownership and Shoot imports

- Continue maintaining Venue listings with `isClaimed: false` for newly
  imported records. Automated scrapers never overwrite an existing Venue,
  whether claimed or unclaimed. Claimed Venue details are owner-controlled;
  source differences remain review information.
- Continue discovering and importing new source-supported Shoots organized
  by either claimed or unclaimed Venues. A Venue's claim status does not
  suppress new Shoot discovery or import.
- Never overwrite an existing Shoot, including one organized by a claimed
  Venue. The insert-only rule applies regardless of organizer claim status.
- Every newly imported Shoot has `isVerified: false`. This verification state
  is not a public-listing filter: unverified Shoots remain publicly visible
  under the approved product policy.
- Association-organized Shoots are independent of any physical Venue's claim
  status. Their Association organizer, event location, and any Venue at that
  site remain distinct.

### Future Venue Admin requirements — not implemented

These are future operational requirements, not current scraper behavior or
schema additions:

- Provide a queue of newly imported Shoots awaiting verification.
- Support Verify, Edit & Verify, and Reject actions.
- Send consolidated notifications for newly imported Shoots and deduplicate
  notifications so repeated scraper runs do not create repeated alerts.
- Protect rejected Shoots from automatic reimport unless an authorized action
  explicitly reopens them.
- Authorize administrative actions based on the Shoot's organizer identity.

The current V2 scraper pipeline does not implement these Venue Admin workflows,
notifications, rejection history, or organizer-based authorization.

Association and ShootGroup catalogs are canonical inputs. Association records
use `AssocID`; ShootGroup and Venue references must resolve to existing
catalog records before insertion. Seed tools are separate operations and do
not run as a side effect of normal event persistence.

## Shared implementation map

| Responsibility | Main shared files |
|---|---|
| Shoot/Venue normalization and processing | `shoot-processing.mjs`, `candidate-validator.mjs` |
| Event classification and Destination identities | `event-classifier.mjs`, `destination-allowlist.mjs` |
| Deterministic Shoot IDs and insert-only safeguards | `shoot-id.mjs`, `insert-only.mjs` |
| Coordinates | `location-utils.mjs` |
| Strict V2 data contracts | `models/ShootV2Schema.mjs`, `models/VenueV2Schema.mjs`, `models/AssociationV2Schema.mjs`, `models/ShootGroupV2Schema.mjs` |
| Reviewed candidate insertion | `apply-reviewed.mjs` |
| Association rules-page policy | `scrapers/associations/association-rules-policy.mjs`, `models/AssociationV2Schema.mjs` |
