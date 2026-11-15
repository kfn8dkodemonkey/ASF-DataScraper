# V2 Rules Change Log

This log records approved changes to the V2 data contract. It is not a scraper
run log; generated run reports belong in the ignored review-log directory.

## Current baseline — 2026-11-14

- Centralized Shoot and Venue processing with strict V2 schemas and review
  routing for missing, conflicting, or unsupported source data.
- Exactly one Shoot organizer: a Venue (`venueId`) or an Association
  (`associationId`). Sanctioning relationships, ShootGroups, and physical
  `eventLocation` remain independent.
- Venue IDs use cleaned Venue name + city + state. Venue-organized Shoot IDs
  retain the existing formula; Association-organized IDs use the reserved
  `::association::` namespace. Multi-location duplicates are distinguished by
  suffixes only when event identity and location evidence support separate
  occurrences.
- Classification is centralized with Destination → Regional → State → Local
  priority. Destination requires an approved canonical Destination group or a
  verified standalone allowlist match. Duration remains informational;
  `isDestination` derives from `eventType`.
- Location coordinates prefer official event-specific source maps, then
  verified exact-address geocoding. Lower precision is subject to the approved
  location policy. Unsupported or unresolved locations remain in review.
- Normal scraper persistence is insert-only. Existing records are not
  overwritten; any correction uses a separately approved, explicitly scoped
  workflow.

## Recording future changes

For each approved contract change, add a dated entry describing the changed
rule, affected schemas/shared utilities, compatibility considerations, and
tests or validation performed. Do not record unapproved proposals as active
rules.
