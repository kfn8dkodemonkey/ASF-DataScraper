import path from "node:path";
import { fileURLToPath } from "node:url";
import { seedNationalAssociations } from "./seedNationalAssociations.mjs";
import { seedEventOrganizations } from "../organizations/seedEventOrganizations.mjs";

/**
 * Seed canonical Association and source-confirmed Event Organization records.
 * Default execution remains read-only with respect to MongoDB.
 */
export async function seedAssociations({ apply = process.argv.includes("--apply") } = {}) {
  const associations = await seedNationalAssociations({ apply });
  const eventOrganizations = await seedEventOrganizations({ apply });
  return { associations, eventOrganizations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seedAssociations().catch((error) => {
    console.error(`Association seed failed: ${error.message}`);
    process.exitCode = 1;
  });
}
