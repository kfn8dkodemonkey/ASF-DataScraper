import { spawnSync } from "node:child_process";

// Catalogs first, then Venue sources, then event sources. No command receives --apply.
const commands = [
  ["seed national Associations", "./scripts-2/scrapers/associations/seedNationalAssociations.mjs"],
  ["seed NASP Association", "./scripts-2/scrapers/associations/seedNaspAssociation.mjs"],
  ["preview program groups", "./scripts-2/scrapers/associations/seedArcheryProgramGroups.mjs"],
  ["NFAA Clubs and Shops / Venues", "./scripts-2/scrapers/NFAA/NFAA-ClubsShops.mjs"],
  ["NFAA Ranges / Venues", "./scripts-2/scrapers/NFAA/NFAA-Ranges.mjs"],
  ["ASA Local events", "./scripts-2/scrapers/ASA/ASA-Local.mjs"],
  ["ASA Destination events", "./scripts-2/scrapers/ASA/ASA-Dest.mjs"],
  ["CBA events", "./scripts-2/scrapers/CBA/CBA-Events.mjs"],
  ["NASP events", "./scripts-2/scrapers/NASP/NASP-Events.mjs"],
  ["NFAA events", "./scripts-2/scrapers/NFAA/NFAA-Events.mjs"],
  ["RMAA events", "./scripts-2/scrapers/RMAA/RMAA-Events.mjs"],
  ["UAA events", "./scripts-2/scrapers/UAA/UAA-Events.mjs"],
  ["USAA events", "./scripts-2/scrapers/USAA/USAA-Events.mjs"],
  ["WSAA events", "./scripts-2/scrapers/WSAA/WSAA-Events.mjs"],
];

for (const [label, script] of commands) {
  console.log(`\n=== Preview: ${label} ===`);
  const result = spawnSync(process.execPath, [script], { stdio: "inherit", env: { ...process.env } });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`Preview run stopped at ${label} (exit ${result.status ?? "signal"}).`);
    process.exit(result.status || 1);
  }
  // Child processes have independent in-memory Nominatim throttles.
  await new Promise(resolve => setTimeout(resolve, 15000));
}
console.log("\nAll scraper previews completed. No --apply flags were used.");
