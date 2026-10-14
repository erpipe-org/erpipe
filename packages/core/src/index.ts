export { canonicalJson } from "./approval/canonical.js";
export {
  type ApprovalTokenStore,
  buildApprovalToken,
  MemoryApprovalStore,
  verifyWriteApproval,
  WRITE_APPROVAL_TTL_MS,
  type WriteApproval,
} from "./approval/token.js";
export { assertDomainList, isDomainList } from "./domain.js";
export {
  type AggregateMeasure,
  attributeRecords,
  clampCrossInstanceLimit,
  combineAccountingByCurrency,
  combineAdditiveAggregates,
  DEFAULT_CROSS_INSTANCE_CONCURRENCY,
  DEFAULT_CROSS_INSTANCE_LIMIT,
  type CurrencyAccountingReport,
  fanOut,
  type FanOutResult,
  type InstanceMeta,
  type InstanceSelection,
  type InstanceSelector,
  INSTANCE_TAG_KEY,
  INSTANCE_KEY_PATTERN,
  MAX_INSTANCE_KEY_LENGTH,
  isCanonicalInstanceKey,
  makeFanOutResult,
  MAX_CROSS_INSTANCE_LIMIT,
  MAX_CROSS_INSTANCE_RECORDS,
  MAX_CROSS_INSTANCE_TARGETS,
  selectInstances,
} from "./cross-instance.js";
export { isOdooError, OdooError, type OdooErrorCode } from "./errors.js";
export { FieldPolicy, type FieldPolicyDoc } from "./field-policy.js";
export {
  ModelAllowlist,
  modelOpDenied,
  type ModelAllowlistDenial,
  type ModelAllowlistDoc,
  type ModelAllowlistEntry,
  type ModelOp,
} from "./model-allowlist.js";
export {
  attachOdooWebUrls,
  fetchWebBaseUrl,
  joinOdooWebRecordUrl,
  odooWebRecordUrls,
  recordIdsFromWriteResult,
} from "./odoo-web-url.js";
export {
  addCloudV1ToolContracts,
  CLOUD_V1_PYTHON_CONTRACTS,
  type CloudV1ToolContract,
  type CloudV1ToolName,
  cloudV1StructuredContent,
  getCloudV1ToolContract,
  type JsonSchema,
} from "./mcp-contracts.js";
export {
  CLOUD_V1_PROMPTS,
  type CloudV1PromptName,
  PROMPT_CATALOG,
  type PromptDef,
  promptCustomerOnboarding,
  promptDiagnoseFailedOdooCall,
  promptFitGapWorkshop,
  promptInvoiceApprovalChain,
  promptJson2MigrationPlan,
  promptPoToReceipt,
  promptSafeWriteReview,
  renderCloudPrompt,
} from "./prompts.js";
export {
  CLOUD_V1_RESOURCES,
  type OdooResourceContext,
  estimatedBase64Bytes,
  parseBinSizeProbe,
  parseRecordFieldPath,
  readCloudV1Resource,
} from "./resources.js";
export {
  buildTextQueryDomain,
  DEFAULT_MAX_SMART_FIELDS,
  isSensitiveFieldName,
  rankRelevantFields,
  selectSmartFields,
} from "./smart-fields.js";
export { type BuildDomainResult, buildDomain, type DomainConditionInput } from "./tools/domain.js";
export {
  ABS_MAX_LIMIT,
  assertDomainAndOrderAllowed,
  BULK_READ_ID_CAP,
  clampLimit,
  DEFAULT_PREVIEW_SLICE,
  extractDomainFields,
  extractOrderFields,
  fail,
  fieldsGet,
  filterFieldsMetadata,
  MAX_SEARCH_LIMIT,
  SEARCH_RECORDS_DEFAULT_LIMIT,
  SEARCH_RECORDS_MAX_LIMIT,
  normalizeDomainInput,
  PREVIEW_SLICE_MED,
  resolveReadFields,
  type ToolResult,
  validateMethodName,
  validateModelName,
} from "./tools/helpers.js";
export {
  ABS_MAX_ATTACHMENT_BYTES,
  aggregateRecords,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  diagnoseAccess,
  diagnoseOdooCall,
  getCurrentContext,
  getOdooProfile,
  inspectModelRelationships,
  PHASE2_TOOLS,
  readAttachment,
  schemaCatalog,
  searchEmployee,
  searchHolidays,
} from "./tools/phase2.js";
export {
  classifyModelError,
  compactFieldsGet,
  INTENT_PACKS,
  isInvalidFieldError,
  modelFacts,
  resolveIntentPackModels,
  schemaHintForModel,
} from "./tools/model-facts.js";
export {
  buildDomainTool,
  getModelFields,
  healthCheck,
  listModels,
  readRecord,
  searchRecords,
} from "./tools/read.js";
export {
  ABS_MAX_REPORT_BYTES,
  BUSINESS_PACKS,
  businessPackReport,
  businessPackReportLive,
  classifyMethodSafety,
  DEFAULT_MAX_REPORT_BYTES,
  fitGapReport,
  generateJson2Payload,
  PHASE4_TOOLS,
  renderReport,
  upgradeRiskReport,
} from "./tools/reports.js";
export {
  chatterPost,
  countExecuteMethodIds,
  hashFieldsGet,
  executeApprovedWrite,
  executeMethod,
  MAX_CHATTER_BODY_LENGTH,
  PHASE3_TOOLS,
  previewWrite,
  sanitizeOdooContext,
  validateWrite,
} from "./tools/write.js";
export {
  buildJson2Payload,
  type Json2Config,
  Json2Transport,
} from "./transport/json2.js";
export { FIELDS_GET_ATTRIBUTES, JSON2_POSITIONAL_ARG_MAP } from "./transport/json2-map.js";
export type {
  ConnectionConfig,
  OdooTransport,
  OdooVersion,
} from "./transport/types.js";
export { assertSafeOdooUrl, normalizeOdooOrigin } from "./transport/url-policy.js";
export { type XmlRpcConfig, XmlRpcTransport } from "./transport/xmlrpc.js";
export { type CloudflareAccessConfig, normalizeCloudflareAccess } from "./transport/cloudflare-access.js";

/** Cloud tool surface: D14 (23) + read_attachment + render_report + model_facts + get_current_context. */
export const CLOUD_V1_TOOL_COUNT = 27;
export const CLOUD_V1_PROMPT_COUNT = 7;
export const PHASE1_TOOLS = [
  "search_records",
  "model_facts",
  "read_record",
  "build_domain",
  "list_models",
  "get_model_fields",
  "health_check",
] as const;
export { domainInputSchema, DOMAIN_INPUT_HINT } from "./domain-input.js";
