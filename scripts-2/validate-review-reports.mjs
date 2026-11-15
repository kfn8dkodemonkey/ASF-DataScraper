import fs from "node:fs/promises";
import path from "node:path";
import { validateV2Candidate, validateV2Group } from "./candidate-validator.mjs";

const root = path.resolve("scripts-2", "review_log");
const files = [];
async function collect(directory) {
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) await collect(full);
    else if (entry.isFile() && entry.name.endsWith(".json")) files.push(full);
  }
}

await collect(root);
let checked = 0;
let failures = 0;
const findings = [];
for (const file of files) {
  let report;
  try { report = JSON.parse(await fs.readFile(file, "utf8")); }
  catch (error) { findings.push({ file, error: `Invalid JSON: ${error.message}` }); failures++; continue; }
  const candidates = [];
  for (const item of [...(report.validRecords || []), ...(report.venueRecords || []), ...(report.accepted || [])]) candidates.push({ candidate: item?.normalizedCandidate || item, kind: item?.vname || item?.normalizedCandidate?.vname ? "Venue" : "Shoot" });
  for (const { candidate, kind } of candidates) {
    checked++;
    const reasons = validateV2Candidate(candidate, kind);
    if (reasons.length) { failures++; findings.push({ file, kind, id: candidate?.venueId || candidate?.shootId || null, reasons }); }
  }
  for (const group of report.groupRecords || []) {
    checked++;
    const reasons = validateV2Group(group);
    if (reasons.length) { failures++; findings.push({ file, kind: "ShootGroup", id: group?.groupId || null, reasons }); }
  }
}

console.log(JSON.stringify({ reportFiles: files.length, checkedValidCandidates: checked, failures, findings }, null, 2));
if (failures) process.exitCode = 1;
