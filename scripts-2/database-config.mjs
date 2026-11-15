export const DATABASE_TARGETS = Object.freeze({
  development: "ASFinder-Dev",
  production: "ASFinder",
})

// New v2 scraper writes target development unless explicitly overridden.
export const SCRAPER_DATABASE_NAME =
  process.env.MONGODB_DATABASE || DATABASE_TARGETS.development

// Audits default to the approved development database; they never write.
export const AUDIT_DATABASE_NAME =
  process.env.MONGODB_AUDIT_DATABASE || DATABASE_TARGETS.development
