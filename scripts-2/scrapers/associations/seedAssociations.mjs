import path from "node:path";
import { fileURLToPath } from "node:url";
import { seedNationalAssociations } from "./seedNationalAssociations.mjs";

/**
 * Seed the national Association catalog.
 * Records are inserted by canonical AssocID only when no record exists.
 * Existing Association records are left unchanged. Default execution remains
 * read-only with respect to MongoDB.
 */
export async function seedAssociations({ apply = process.argv.includes("--apply") } = {}) {
  return seedNationalAssociations({ apply });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedAssociations().catch((error) => {
    console.error(`Association seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
