import OrganizationV2Schema from "./OrganizationV2Schema.mjs";
export { isValidRulesUrl } from "./rules-url.mjs";

// Compatibility import path. The schema now validates the organizations collection.
const AssociationV2Schema = OrganizationV2Schema;
export default AssociationV2Schema;
