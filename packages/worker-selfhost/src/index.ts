/**
 * ERPipe self-host Worker — OAuth + /{slug}/mcp + 27 phase tools + ping + 7 prompts.
 */
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import {
  domainInputSchema,
  aggregateRecords,
  buildDomainTool,
  businessPackReportLive,
  CLOUD_V1_PROMPT_COUNT,
  CLOUD_V1_PROMPTS,
  chatterPost,
  type DomainConditionInput,
  diagnoseAccess,
  diagnoseOdooCall,
  executeApprovedWrite,
  executeMethod,
  FieldPolicy,
  fitGapReport,
  generateJson2Payload,
  getCurrentContext,
  getModelFields,
  getOdooProfile,
  healthCheck,
  inspectModelRelationships,
  Json2Transport,
  listModels,
  MemoryApprovalStore,
  ModelAllowlist,
  modelFacts,
  type OdooTransport,
  OdooError,
  PHASE1_TOOLS,
  PHASE2_TOOLS,
  PHASE3_TOOLS,
  PHASE4_TOOLS,
  previewWrite,
  readAttachment,
  readRecord,
  renderCloudPrompt,
  renderReport,
  schemaCatalog,
  searchEmployee,
  searchHolidays,
  searchRecords,
  upgradeRiskReport,
  validateWrite,
  type WriteApproval,
  XmlRpcTransport,
} from "@erpipe/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";
import { createAuthApp } from "./auth";
import { cloudflareAccessFromEnv } from "./cloudflare-access";
import { installCloudV1ContractCompatibility } from "./mcp-contracts";
import { registerResources } from "./resources";
import { mcpPath, parseSlugFromPath } from "./routes";

export type Props = {
  ownerAuthVersion?: number;
  userId: string;
  email: string;
  slug: string;
  connectionId: string;
};

export type Env = {
  OAUTH_KV: KVNamespace;
  MCP_OBJECT: DurableObjectNamespace;
  CONNECTION_SLUG?: string;
  SELFHOST_AUTH_SECRET?: string;
  ODOO_URL?: string;
  ODOO_DB?: string;
  ODOO_API_KEY?: string;
  ODOO_USERNAME?: string;
  ODOO_PASSWORD?: string;
  ODOO_TRANSPORT?: string;
  ODOO_LOCALE?: string;
  ODOO_JSON2_DB_HEADER?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  ODOO_MCP_ENABLE_WRITES?: string;
  ODOO_MCP_ALLOW_UNKNOWN_METHODS?: string;
  ODOO_MCP_FIELD_POLICY_JSON?: string;
  ODOO_MCP_MODEL_ALLOWLIST_JSON?: string;
};

function connectionSlug(env: Env): string {
  const s = (env.CONNECTION_SLUG ?? "default").toLowerCase().trim();
  return s || "default";
}

function makeTransport(env: Env): OdooTransport | null {
  const url = env.ODOO_URL?.trim();
  const db = env.ODOO_DB?.trim();
  if (!url || !db) return null;

  const transportPref = (env.ODOO_TRANSPORT ?? "").toLowerCase();
  const cfAccess = cloudflareAccessFromEnv(env);
  const apiKey = env.ODOO_API_KEY?.trim();
  const password = env.ODOO_PASSWORD?.trim() || apiKey;
  const username = env.ODOO_USERNAME?.trim();

  const useJson2 =
    transportPref === "json2" || (transportPref !== "xmlrpc" && !!apiKey && !env.ODOO_PASSWORD);

  if (useJson2) {
    if (!apiKey) return null;
    return new Json2Transport({
      url,
      db,
      apiKey,
      locale: env.ODOO_LOCALE,
      json2DbHeader: env.ODOO_JSON2_DB_HEADER !== "0",
      allowHttp: true,
      cfAccess,
    });
  }

  // xmlrpc/JSON-RPC-password path: username is required. Previously this fell
  // back silently to Odoo's default "admin" — do not guess; surface the gap.
  if (!password) return null;
  if (!username) {
    console.warn(
      "ODOO_USERNAME is not set; refusing to fall back to the default 'admin' account. Set ODOO_USERNAME explicitly.",
    );
    return null;
  }
  return new XmlRpcTransport({
    url,
    db,
    username,
    password,
    locale: env.ODOO_LOCALE,
    allowHttp: true,
    cfAccess,
  });
}

function textResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  };
}

function promptResult(text: string) {
  return {
    messages: [
      {
        role: "user" as const,
        content: { type: "text" as const, text },
      },
    ],
  };
}

function noOdoo() {
  return textResult({
    success: false,
    error:
      "Odoo not configured. Set ODOO_URL, ODOO_DB, and ODOO_PASSWORD (xmlrpc) or ODOO_API_KEY (json2).",
  });
}

export class SelfhostMcp extends McpAgent<Env, Record<string, never>, Props> {
  server = new McpServer({
    name: "erpipe-selfhost",
    version: "0.4.0",
  });

  /** Per-session approval tokens (consume-once). */
  private approvalStore = new MemoryApprovalStore();

  async init() {
    const transport = makeTransport(this.env);
    const writesEnabled =
      this.env.ODOO_MCP_ENABLE_WRITES === "1" || this.env.ODOO_MCP_ENABLE_WRITES === "true";
    const allowUnknown =
      this.env.ODOO_MCP_ALLOW_UNKNOWN_METHODS === "1" ||
      this.env.ODOO_MCP_ALLOW_UNKNOWN_METHODS === "true";
    let fieldPolicy = new FieldPolicy();
    if (this.env.ODOO_MCP_FIELD_POLICY_JSON) {
      try {
        fieldPolicy = FieldPolicy.fromDoc(
          JSON.parse(this.env.ODOO_MCP_FIELD_POLICY_JSON) as object,
        );
      } catch {
        console.warn(
          "ODOO_MCP_FIELD_POLICY_JSON could not be parsed; refusing field output until it is fixed.",
        );
        fieldPolicy = FieldPolicy.fromDoc({ field_acl: { default: { "*": { mode: "allow", fields: [] } } } });
        if (transport) {
          const refuse = async () => { throw new OdooError("ACCESS_DENIED", "Invalid ODOO_MCP_FIELD_POLICY_JSON; Odoo calls are disabled until it is corrected."); };
          transport.executeKw = refuse;
          transport.serverVersion = refuse;
        }
      }
    }
    let modelAllowlist = ModelAllowlist.open();
    if (this.env.ODOO_MCP_MODEL_ALLOWLIST_JSON) {
      try {
        modelAllowlist = ModelAllowlist.fromDoc(
          JSON.parse(this.env.ODOO_MCP_MODEL_ALLOWLIST_JSON) as object,
        );
      } catch {
        modelAllowlist = ModelAllowlist.unavailable(
          "ODOO_MCP_MODEL_ALLOWLIST_JSON is malformed; refusing model operations until it is fixed.",
        );
      }
    }
    installCloudV1ContractCompatibility(this.server);
    registerResources(this.server, transport, fieldPolicy, modelAllowlist);
    const allTools = [...PHASE1_TOOLS, ...PHASE2_TOOLS, ...PHASE3_TOOLS, ...PHASE4_TOOLS, "ping"];

    const readAnnotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    } as const;
    const writeAnnotations = {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    } as const;

    this.server.tool(
      "ping",
      "Only if asked whether this Odoo connection is down.",
      {},
      readAnnotations,
      async () =>
        textResult({
          ok: true,
          product: "erpipe-selfhost",
          slug: this.props?.slug ?? null,
          connectionId: this.props?.connectionId ?? null,
          odoo_configured: transport !== null,
          transport: transport?.kind ?? null,
          tools: allTools,
          prompts: [...CLOUD_V1_PROMPTS],
        }),
    );

    this.server.tool(
      "health_check",
      "Only if asked whether this Odoo connection is down.",
      {},
      readAnnotations,
      async () =>
        textResult(
          healthCheck({
            name: "erpipe-selfhost",
            toolCount: allTools.length,
            promptCount: CLOUD_V1_PROMPT_COUNT,
            writesEnabled,
            transport: transport?.kind ?? null,
            allowUnknownMethods: allowUnknown,
          }),
        ),
    );

    this.server.tool(
      "list_models",
      "List Odoo models with optional name filtering",
      {
        query: z.string().optional(),
        limit: z.number().int().positive().optional(),
      },
      readAnnotations,
      async ({ query, limit }) => {
        if (!transport) return noOdoo();
        return textResult(await listModels(transport, { query, limit, modelAllowlist }));
      },
    );

    this.server.tool(
      "get_model_fields",
      "Get field metadata for a specific Odoo model",
      {
        model: z.string(),
        field_names: z.array(z.string()).optional(),
        relevance: z.string().optional(),
        max_fields: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await getModelFields(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "model_facts",
      "Use once per model before structured search/write. Returns live fields. Prefer models=[technical names]. Never invent fields. Reuse cache_key this session.",
      {
        models: z.array(z.string()).optional(),
        query: z.string().optional(),
        intent: z.enum(["search", "write", "domain", "overview"]).optional(),
        max_models: z.number().int().positive().optional(),
        max_fields: z.number().int().positive().optional(),
        field_names: z.array(z.string()).optional(),
        include_relations: z.boolean().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await modelFacts(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "search_records",
      "Search Odoo records. Omit fields; prefer query=; default limit 10, max 50; never empty query+domain. Pass domain as a native JSON array, e.g. [[\"id\",\"in\",[101,102]]].",
      {
        model: z.string(),
        domain: domainInputSchema,
        fields: z.array(z.string()).optional(),
        limit: z.number().int().positive().max(50).optional(),
        offset: z.number().int().nonnegative().optional(),
        order: z.string().optional(),
        query: z.string().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await searchRecords(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "read_record",
      "Read a single Odoo record by model and ID",
      {
        model: z.string(),
        record_id: z.number().int().positive(),
        fields: z.array(z.string()).optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await readRecord(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "build_domain",
      "Build and validate an Odoo domain from structured conditions",
      {
        conditions: z.array(
          z.object({
            field: z.string(),
            operator: z.string(),
            value: z.unknown(),
          }),
        ),
        logical_operator: z.string().optional(),
      },
      readAnnotations,
      async ({ conditions, logical_operator }) =>
        textResult(
          buildDomainTool({
            conditions: conditions as DomainConditionInput[],
            logical_operator,
          }),
        ),
    );

    // --- Phase 2 ---
    this.server.tool(
      "get_odoo_profile",
      "Read a bounded profile of the connected Odoo environment",
      {
        include_modules: z.boolean().optional(),
        module_limit: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(await getOdooProfile(transport, { ...args, modelAllowlist }));
      },
    );

    this.server.tool(
      "get_current_context",
      "Read timezone and companies for the connected Odoo user. Does not list installed modules.",
      {},
      readAnnotations,
      async () => {
        if (!transport) return noOdoo();
        return textResult(await getCurrentContext(transport, { modelAllowlist }));
      },
    );

    this.server.tool(
      "schema_catalog",
      "Build a bounded Odoo model schema catalog",
      {
        query: z.string().optional(),
        models: z.array(z.string()).optional(),
        include_fields: z.boolean().optional(),
        limit: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await schemaCatalog(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "aggregate_records",
      "Group records server-side and aggregate measures (read_group). With measures and an empty group_by, returns one total row over the whole domain. For a breakdown, group_by needs stored fields from model_facts.",
      {
        model: z.string(),
        group_by: z.array(z.string()),
        measures: z.array(z.string()).optional(),
        domain: domainInputSchema,
        lazy: z.boolean().optional(),
        limit: z.number().int().positive().optional(),
        offset: z.number().int().nonnegative().optional(),
        order: z.string().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await aggregateRecords(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "search_employee",
      "Search for employees by name",
      {
        name: z.string(),
        limit: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(await searchEmployee(transport, { ...args, modelAllowlist }));
      },
    );

    this.server.tool(
      "search_holidays",
      "Search holidays within a date range",
      {
        start_date: z.string(),
        end_date: z.string(),
        employee_id: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(await searchHolidays(transport, { ...args, modelAllowlist }));
      },
    );

    this.server.tool(
      "diagnose_odoo_call",
      "Diagnose model/method/payload issues without executing the call",
      {
        model: z.string(),
        method: z.string(),
        args: z.array(z.unknown()).optional(),
        kwargs: z.record(z.string(), z.unknown()).optional(),
        transport: z.string().optional(),
        target_version: z.string().optional(),
      },
      readAnnotations,
      async (args) => textResult(diagnoseOdooCall({ ...args, modelAllowlist })),
    );

    this.server.tool(
      "inspect_model_relationships",
      "Inspect model relationships and required field metadata",
      {
        model: z.string(),
        include_readonly: z.boolean().optional(),
        include_computed: z.boolean().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await inspectModelRelationships(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "diagnose_access",
      "Diagnose ACL visibility for an Odoo model (current credentials)",
      {
        model: z.string(),
        operation: z.string().optional(),
        domain: domainInputSchema,
        record_ids: z.array(z.number().int().positive()).optional(),
        expected_count: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await diagnoseAccess(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    this.server.tool(
      "read_attachment",
      "Read ir.attachment metadata or base64 content (size-capped, read-only)",
      {
        attachment_id: z.number().int().positive().optional(),
        domain: domainInputSchema,
        limit: z.number().int().positive().optional(),
        max_bytes: z.number().int().positive().optional(),
        include_datas: z.boolean().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await readAttachment(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    // --- Phase 3 writes ---
    this.server.tool(
      "preview_write",
      "Preview a standard write and build an approval token (does not execute)",
      {
        model: z.string(),
        operation: z.string(),
        values: z.record(z.string(), z.unknown()).optional(),
        values_list: z.array(z.record(z.string(), z.unknown())).optional(),
        record_ids: z.array(z.number().int().positive()).optional(),
        context: z.record(z.string(), z.unknown()).optional(),
      },
      readAnnotations,
      async (args) =>
        textResult(
          await previewWrite({
            ...args,
            instance: "default",
            modelAllowlist,
          }),
        ),
    );

    this.server.tool(
      "validate_write",
      "Validate write payload against live fields_get and store approval token",
      {
        model: z.string(),
        operation: z.string(),
        values: z.record(z.string(), z.unknown()).optional(),
        values_list: z.array(z.record(z.string(), z.unknown())).optional(),
        record_ids: z.array(z.number().int().positive()).optional(),
        context: z.record(z.string(), z.unknown()).optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await validateWrite(transport, this.approvalStore, {
            ...args,
            instance: "default",
            fieldPolicy,
            modelAllowlist,
          }),
        );
      },
    );

    this.server.tool(
      "execute_approved_write",
      "Execute a previously validated write (requires writes_enabled + confirm)",
      {
        approval: z.record(z.string(), z.unknown()),
        confirm: z.boolean().optional(),
      },
      writeAnnotations,
      async ({ approval, confirm }) => {
        if (!transport) return noOdoo();
        return textResult(
          await executeApprovedWrite(transport, this.approvalStore, {
            approval: approval as WriteApproval,
            confirm: !!confirm,
            writesEnabled,
            fieldPolicy,
            modelAllowlist,
          }),
        );
      },
    );

    this.server.tool(
      "chatter_post",
      "Post a chatter note (writes_enabled only; no approval token)",
      {
        model: z.string(),
        record_id: z.number().int().positive(),
        body: z.string(),
      },
      writeAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(await chatterPost(transport, { ...args, writesEnabled, modelAllowlist }));
      },
    );

    this.server.tool(
      "execute_method",
      "Run a non-CRUD method. NEVER search_read/search_count/read (use search_records/read_record) or create/write/unlink (use preview_write). Batch records: JSON2 args=[] with kwargs={ids:[id1,id2,...],...namedParams}; XMLRPC args=[[id1,id2,...]]. JSON2 api.model methods use named kwargs without ids. Writes and method allowlist gates apply.",
      {
        model: z.string(),
        method: z.string(),
        args: z.array(z.unknown()).optional(),
        kwargs: z.record(z.string(), z.unknown()).optional(),
      },
      writeAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await executeMethod(transport, {
            ...args,
            instance: "default",
            fieldPolicy,
            writesEnabled,
            allowUnknownMethods: allowUnknown,
            modelAllowlist,
          }),
        );
      },
    );

    // --- Phase 4 reports (D14 → 23 tools) ---
    this.server.tool(
      "generate_json2_payload",
      "Build a JSON-2 request preview without network access",
      {
        model: z.string(),
        method: z.string(),
        args: z.array(z.unknown()).optional(),
        kwargs: z.record(z.string(), z.unknown()).optional(),
        base_url: z.string().optional(),
        database: z.string().optional(),
        include_database_header: z.boolean().optional(),
        target_version: z.string().optional().describe("Target Odoo version; needed for positional read_group on Odoo 20."),
      },
      readAnnotations,
      async (args) => textResult(generateJson2Payload(args)),
    );

    this.server.tool(
      "upgrade_risk_report",
      "Report Odoo upgrade and JSON-2 migration risks (input-driven)",
      {
        source_version: z.string().optional(),
        target_version: z.string().optional(),
        modules: z.array(z.record(z.string(), z.unknown())).optional(),
        methods: z.array(z.record(z.string(), z.unknown())).optional(),
        source_findings: z.array(z.record(z.string(), z.unknown())).optional(),
        observed_errors: z.array(z.unknown()).optional(),
        use_live_metadata: z.boolean().optional(),
        include_debug: z.boolean().optional(),
      },
      readAnnotations,
      async (args) => textResult(upgradeRiskReport(args)),
    );

    this.server.tool(
      "fit_gap_report",
      "Classify Odoo requirements into fit/gap implementation buckets",
      {
        requirements: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])),
        available_models: z.array(z.string()).optional(),
        available_fields: z.record(z.string(), z.unknown()).optional(),
        installed_modules: z
          .array(z.union([z.string(), z.record(z.string(), z.unknown())]))
          .optional(),
        business_context: z.record(z.string(), z.unknown()).optional(),
        use_live_metadata: z.boolean().optional(),
      },
      readAnnotations,
      async (args) => textResult(fitGapReport(args)),
    );

    this.server.tool(
      "business_pack_report",
      "Report expected modules, models, and safe discovery calls for a business pack",
      {
        pack: z.string(),
        use_live_metadata: z.boolean().optional(),
        module_limit: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => textResult(await businessPackReportLive(transport, { ...args, modelAllowlist })),
    );

    this.server.tool(
      "render_report",
      "Render an Odoo QWeb PDF report (invoice, SO, picking) as base64",
      {
        model: z.string(),
        record_id: z.number().int().positive(),
        report_name: z.string().optional(),
        report_id: z.number().int().positive().optional(),
        max_bytes: z.number().int().positive().optional(),
      },
      readAnnotations,
      async (args) => {
        if (!transport) return noOdoo();
        return textResult(
          await renderReport(transport, {
            ...args,
            modelAllowlist,
            fieldPolicy,
            instance: "default",
          }),
        );
      },
    );

    // --- Cloud v1 prompts (7) ---
    this.server.registerPrompt(
      "diagnose_failed_odoo_call",
      {
        description: "Guide an assistant through diagnosing a failed Odoo model call.",
        argsSchema: {
          model: z.string().describe("Odoo model technical name"),
          method: z.string().describe("Method that failed"),
          error: z.string().optional().describe("Observed error text"),
        },
      },
      async (args) => promptResult(renderCloudPrompt("diagnose_failed_odoo_call", args) ?? ""),
    );

    this.server.registerPrompt(
      "fit_gap_workshop",
      {
        description: "Structure an Odoo fit/gap workshop from raw requirements.",
        argsSchema: {
          requirement: z.string().describe("Business requirement text"),
        },
      },
      async (args) => promptResult(renderCloudPrompt("fit_gap_workshop", args) ?? ""),
    );

    this.server.registerPrompt(
      "json2_migration_plan",
      {
        description: "Plan migration from XML-RPC/JSON-RPC style calls to Odoo JSON-2.",
        argsSchema: {
          model: z.string().describe("Odoo model technical name"),
          method: z.string().describe("Method to migrate"),
        },
      },
      async (args) => promptResult(renderCloudPrompt("json2_migration_plan", args) ?? ""),
    );

    this.server.registerPrompt(
      "safe_write_review",
      {
        description: "Review a proposed create/write/unlink before execution.",
        argsSchema: {
          model: z.string().describe("Odoo model technical name"),
          operation: z.string().describe("create | write | unlink"),
        },
      },
      async (args) => promptResult(renderCloudPrompt("safe_write_review", args) ?? ""),
    );

    this.server.registerPrompt(
      "invoice_approval_chain",
      {
        description:
          "Find, validate, and gated-post draft customer invoices with human checkpoints.",
        argsSchema: {
          journal: z.string().optional().describe("Optional journal filter"),
          date_from: z.string().optional().describe("Optional date from"),
          date_to: z.string().optional().describe("Optional date to"),
        },
      },
      async (args) => promptResult(renderCloudPrompt("invoice_approval_chain", args) ?? ""),
    );

    this.server.registerPrompt(
      "po_to_receipt",
      {
        description:
          "Three-way match a purchase order against its receipt and vendor bill; flag discrepancies.",
        argsSchema: {
          purchase_order: z.string().describe("PO name or id reference"),
        },
      },
      async (args) => promptResult(renderCloudPrompt("po_to_receipt", args) ?? ""),
    );

    this.server.registerPrompt(
      "customer_onboarding",
      {
        description:
          "Dedup-check then create a customer with contacts and payment terms via the write gate.",
        argsSchema: {
          company_name: z.string().describe("Customer company name"),
          email: z.string().optional().describe("Optional email"),
          vat: z.string().optional().describe("Optional VAT/tax id"),
        },
      },
      async (args) => promptResult(renderCloudPrompt("customer_onboarding", args) ?? ""),
    );
  }
}

export function createGuardedApiHandler(expectedSlug: string) {
  const inner = SelfhostMcp.serve("/:slug/mcp");

  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: Props }) {
      const pathSlug = parseSlugFromPath(new URL(request.url).pathname);
      if (!pathSlug || pathSlug !== expectedSlug) {
        return new Response("Not Found", { status: 404 });
      }

      const bound = ctx.props;
      if (bound?.ownerAuthVersion !== 1) {
        return new Response(JSON.stringify({ error: "invalid_token", message: "Reconnect and authorize with the instance owner." }), {status: 401, headers: {"content-type": "application/json", "WWW-Authenticate": 'Bearer error="invalid_token"'}});
      }
      if (bound?.slug && bound.slug !== pathSlug) {
        return new Response(
          JSON.stringify({
            error: "forbidden",
            message: "Token connection does not match URL slug",
            grant_slug: bound.slug,
            path_slug: pathSlug,
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }

      return inner.fetch(request, env, ctx);
    },
  };
}

function buildProvider(env: Env) {
  const slug = connectionSlug(env);
  return new OAuthProvider({
    apiRoute: [mcpPath(slug)],
    apiHandler: createGuardedApiHandler(slug) as any,
    defaultHandler: createAuthApp(slug) as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    allowPlainPKCE: false,
    allowImplicitFlow: false,
    accessTokenTTL: 3600,
    refreshTokenTTL: 2592000,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return buildProvider(env).fetch(request, env, ctx);
  },
};
