# ASF-DataScraper

ASF-DataScraper collects archery Shoot, Venue, Association, and ShootGroup
information from official source sites. The V2 system keeps source-specific
fetching and parsing in scraper adapters and applies shared normalization,
classification, ID generation, validation, review routing, and persistence
rules under `scripts-2/`.

The older `scripts/` and root `models/` paths are legacy code. New V2 work
belongs in `scripts-2/` and should follow the [V2 processing contract](scripts-2/PROCESSING-CONTRACT.md),
[agent/project rules](AGENTS.md), and [V2 rules change log](scripts-2/V2-RULES-CHANGELOG.md).

## Architecture

- `scripts-2/scrapers/` contains the source adapters for Shoot and Venue data.
- `scripts-2/shoot-processing.mjs` and `candidate-validator.mjs` normalize and
  validate candidates centrally.
- `event-classifier.mjs` and `destination-allowlist.mjs` apply shared event
  classifications using source-supported evidence.
- `insert-only.mjs` and `apply-reviewed.mjs` enforce catalog checks, duplicate
  safeguards, and insert-only persistence.
- `scripts-2/models/` defines the strict V2 Shoot, Venue, Association, and
  ShootGroup document contracts.
- `scripts-2/review_log/` and `scripts-2/cache/` are generated local runtime
  data and are not project source.

## V2 processing pipeline

1. A scraper fetches its listing and follows any linked event-detail pages
   before finalizing candidates; it extracts source-confirmed facts and
   provenance.
2. The shared processor normalizes fields, computes Shoot classification,
   inclusive informational duration, and deterministic IDs.
3. Shared validation checks required fields and relationships. Incomplete or
   conflicting candidates enter review rather than receiving guessed values.
4. Preview mode writes local JSON/CSV reports and does not insert into MongoDB.
5. With explicit `--apply`, the persistence path rechecks references and
   duplicates and inserts only new records. Existing records are not updated.

Each Shoot must have exactly one organizer (`venueId` XOR `associationId`).
Physical `eventLocation`, sanctioning Associations, and ShootGroup membership
remain independent. Destination classification requires an approved canonical
Destination group or verified standalone allowlist evidence. See the
[complete V2 contract](scripts-2/PROCESSING-CONTRACT.md).

Association records expose one nullable `rulesUrl` linking to the Association's
official rules webpage. The page may link to individual rules or PDFs; those
documents, rule titles, versions, and rulebook arrays are not stored in V2.
The removed `ruleBooks` field in existing development records requires the
separately approved migration proposal at
[`scripts-2/migrations/association-rules-url-migration-proposal-2026-11-20.json`](scripts-2/migrations/association-rules-url-migration-proposal-2026-11-20.json).
The Gatsby frontend must adopt `rulesUrl` after the database migration is
approved and completed.

## Installation and configuration

Requires Node.js and npm. Install the locked dependencies with:

```sh
npm ci
```

Copy `.env.example` to `.env` and replace placeholders locally. Never commit
`.env` or paste credentials into issues or logs. `MONGODB_URI` is required for
database operations. V2 write entry points target **`ASFinder-Dev`** explicitly
or use the shared V2 development default. Do not rely on the database name in
the connection URI; do not target production without explicit authorization.

## Safe previews and validation

Scraper commands run in read-only preview mode by default. Do not add
`--apply` when previewing. These commands are defined in `package.json`:

```sh
npm run scrape:nfaa
npm run scrape:asa-dest
npm run preview:all
npm run validate:v2
npm run validate:reports
npm test
```

Previews fetch source sites and may perform permitted geocoding; they generate
local review reports and caches. `preview:all` runs all configured previews in
sequence. `validate:v2` uses synthetic fixtures and does not connect to
MongoDB. `npm test` runs the V2 test suite under `scripts-2/` using Node's
built-in test runner; it excludes legacy paths. GitHub Actions runs the same
suite on pull requests targeting `main` and pushes to `develop`, using the
locked npm dependencies and Node.js 24.11.0. CI validates fixture-based V2
behavior only: it does not verify live source availability, connect to
MongoDB, import records, or deploy the project.

## Dashboard direction

A future DataScraper dashboard should remain separate from scraper execution.
If hosted in this repository, put it in an isolated directory with its own
dependencies and workflows; otherwise use a separate repository. It should
consume a stable backend/API contract rather than importing scraper modules or
writing directly to MongoDB. Dashboard work must not change preview defaults,
source extraction, or insert-only safeguards.
