import { z } from "zod";
import { ManifestValidationError } from "../utils/error.js";

export const SideEffectSchema = z.enum([
  "read",
  "write_reversible",
  "write_irreversible",
]);
export type SideEffect = z.infer<typeof SideEffectSchema>;

export const ManifestStatusSchema = z.enum([
  "draft",
  "verified",
  "published",
  "deprecated",
]);
export type ManifestStatus = z.infer<typeof ManifestStatusSchema>;

export const AuthTypeSchema = z.enum([
  "none",
  "oauth",
  "cookie_vault",
  "api_key",
]);
export type AuthType = z.infer<typeof AuthTypeSchema>;

export const SiteStatusSchema = z.enum(["active", "degraded", "paused"]);
export type SiteStatus = z.infer<typeof SiteStatusSchema>;

export const ExecutionModeSchema = z.enum(["api", "browser"]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export interface JsonSchemaProperty {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string | undefined;
  enum?: Array<string | number | boolean> | undefined;
  default?: unknown;
  minLength?: number | undefined;
  maxLength?: number | undefined;
  minimum?: number | undefined;
  maximum?: number | undefined;
  pattern?: string | undefined;
  format?: string | undefined;
  items?: JsonSchemaProperty | undefined;
  properties?: Record<string, JsonSchemaProperty> | undefined;
  required?: string[] | undefined;
}

export const JsonSchemaPropertySchema: z.ZodType<JsonSchemaProperty> = z.lazy(
  () =>
    z.object({
      type: z.enum([
        "string",
        "number",
        "integer",
        "boolean",
        "array",
        "object",
      ]),
      description: z.string().optional(),
      enum: z
        .array(z.union([z.string(), z.number(), z.boolean()]))
        .min(1)
        .optional(),
      default: z.unknown().optional(),
      minLength: z.number().int().nonnegative().optional(),
      maxLength: z.number().int().nonnegative().optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      pattern: z
        .string()
        .refine(
          (value) => {
            try {
              new RegExp(value);
              return true;
            } catch {
              return false;
            }
          },
          { message: "Invalid regex pattern" },
        )
        .optional(),
      format: z.string().optional(),
      items: JsonSchemaPropertySchema.optional(),
      properties: z.record(z.string(), JsonSchemaPropertySchema).optional(),
      required: z.array(z.string()).optional(),
    }),
);

export const InputSchemaSchema = z
  .object({
    type: z.literal("object"),
    description: z.string().optional(),
    properties: z.record(z.string(), JsonSchemaPropertySchema).default({}),
    required: z.array(z.string()).optional(),
    additionalProperties: z.boolean().optional(),
  })
  .superRefine((schema, ctx) => {
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in schema.properties)) {
          ctx.addIssue({
            code: "custom",
            path: ["required"],
            message: `Required property "${reqKey}" is missing from properties`,
          });
        }
      }
    }
  });
export type InputSchema = z.infer<typeof InputSchemaSchema>;

export const PlaywrightLocatorSchema = z.discriminatedUnion("strategy", [
  z.object({
    strategy: z.literal("role"),
    role: z.string().min(1),
    name: z.string().optional(),
    exact: z.boolean().optional(),
  }),
  z.object({
    strategy: z.literal("label"),
    text: z.string().min(1),
    exact: z.boolean().optional(),
  }),
  z.object({
    strategy: z.literal("placeholder"),
    text: z.string().min(1),
    exact: z.boolean().optional(),
  }),
  z.object({
    strategy: z.literal("text"),
    text: z.string().min(1),
    exact: z.boolean().optional(),
  }),
  z.object({
    strategy: z.literal("testid"),
    testId: z.string().min(1),
  }),
  z.object({
    strategy: z.literal("css"),
    selector: z.string().min(1),
  }),
]);
export type PlaywrightLocator = z.infer<typeof PlaywrightLocatorSchema>;

export const PlaywrightStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("goto"),
    url: z.string().min(1),
    waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
  }),
  z.object({
    action: z.literal("click"),
    locator: PlaywrightLocatorSchema,
    timeoutMs: z.number().int().positive().max(120000).optional(),
  }),
  z.object({
    action: z.literal("fill"),
    locator: PlaywrightLocatorSchema,
    value: z.string(),
    timeoutMs: z.number().int().positive().max(120000).optional(),
  }),
  z.object({
    action: z.literal("select"),
    locator: PlaywrightLocatorSchema,
    value: z.string(),
    timeoutMs: z.number().int().positive().max(120000).optional(),
  }),
  z.object({
    action: z.literal("press"),
    locator: PlaywrightLocatorSchema,
    key: z.string().min(1),
    timeoutMs: z.number().int().positive().max(120000).optional(),
  }),
  z.object({
    action: z.literal("wait_for"),
    locator: PlaywrightLocatorSchema.optional(),
    selector: z.string().min(1).optional(),
    state: z.enum(["visible", "attached", "hidden", "detached"]).optional(),
    timeoutMs: z.number().int().positive().max(120000).optional(),
  }),
  z.object({
    action: z.literal("extract_text"),
    locator: PlaywrightLocatorSchema,
    as: z.string().min(1),
    timeoutMs: z.number().int().positive().max(120000).optional(),
  }),
  z.object({
    action: z.literal("extract_attribute"),
    locator: PlaywrightLocatorSchema,
    attribute: z.string().min(1),
    as: z.string().min(1),
    timeoutMs: z.number().int().positive().max(120000).optional(),
  }),
]);
export type PlaywrightStep = z.infer<typeof PlaywrightStepSchema>;

export const PlaywrightExecutionPlanSchema = z.object({
  kind: z.literal("playwright"),
  url: z.string().min(1),
  steps: z.array(PlaywrightStepSchema).default([]),
  waitUntil: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
  timeoutMs: z.number().int().positive().max(120000).optional(),
});
export type PlaywrightExecutionPlan = z.infer<
  typeof PlaywrightExecutionPlanSchema
>;

export const HttpExecutionPlanSchema = z.object({
  kind: z.literal("http"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  query: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional(),
  body: z.unknown().optional(),
  contentType: z.enum(["json", "form", "text"]).optional(),
  timeoutMs: z.number().int().positive().max(120000).optional(),
  fallback: PlaywrightExecutionPlanSchema.optional(),
});
export type HttpExecutionPlan = z.infer<typeof HttpExecutionPlanSchema>;

export const ExecutionPlanSchema = z.discriminatedUnion("kind", [
  HttpExecutionPlanSchema,
  PlaywrightExecutionPlanSchema,
]);
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

export const VerifyRuleSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("http_status"),
    expected: z.union([
      z.number().int().min(100).max(599),
      z.array(z.number().int().min(100).max(599)).min(1),
    ]),
  }),
  z.object({
    kind: z.literal("json_path_equals"),
    path: z.string().min(1),
    expected: z.unknown(),
  }),
  z.object({
    kind: z.literal("dom_selector_visible"),
    selector: z.string().min(1),
    timeoutMs: z.number().int().positive().max(60000).optional(),
    textContains: z.string().optional(),
  }),
  z.object({
    kind: z.literal("url_matches"),
    pattern: z.string().min(1).refine(
      (value) => {
        try {
          new RegExp(value);
          return true;
        } catch {
          return false;
        }
      },
      { message: "Invalid regex pattern for url_matches" },
    ),
  }),
]);
export type VerifyRule = z.infer<typeof VerifyRuleSchema>;

export const VerifyRulesSchema = z.array(VerifyRuleSchema).min(1);
export type VerifyRules = z.infer<typeof VerifyRulesSchema>;

export const ActionNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{1,63}$/,
    "action_name must be lowercase snake_case starting with a letter (2-64 chars)",
  );

export const ActionManifestInputSchema = z.object({
  id: z.string().min(1).optional(),
  site_id: z.string().min(1),
  action_name: ActionNameSchema,
  version: z.number().int().positive().default(1),
  side_effect: SideEffectSchema,
  requires_auth: z.boolean().default(false),
  status: ManifestStatusSchema.default("draft"),
  input_schema: InputSchemaSchema,
  execution_plan: ExecutionPlanSchema,
  verify_rules: VerifyRulesSchema,
  drift_score: z.number().min(0).max(100).default(0),
  created_at: z.string().optional(),
});
export type ActionManifestInput = z.input<typeof ActionManifestInputSchema>;

export const ActionManifestSchema = ActionManifestInputSchema.extend({
  id: z.string().min(1),
  created_at: z.string(),
});
export type ActionManifest = z.infer<typeof ActionManifestSchema>;

export interface ActionManifestDbRow {
  id: string;
  site_id: string;
  action_name: string;
  version: number;
  side_effect: string;
  requires_auth: number | boolean;
  status: string;
  input_schema: string;
  execution_plan: string;
  verify_rules: string;
  drift_score: number;
  created_at: string;
}

export interface SerializedManifestColumns {
  input_schema: string;
  execution_plan: string;
  verify_rules: string;
}

export type ValidationResult<T> =
  | { success: true; data: T }
  | { success: false; errors: string[] };

function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const pathStr = issue.path.length > 0 ? issue.path.join(".") : "root";
    return `${pathStr}: ${issue.message}`;
  });
}

export function validateManifest(
  obj: unknown,
): ValidationResult<z.infer<typeof ActionManifestInputSchema>> {
  const result = ActionManifestInputSchema.safeParse(obj);
  if (!result.success) {
    return {
      success: false,
      errors: formatZodIssues(result.error),
    };
  }
  return { success: true, data: result.data };
}

export function parseManifest(
  obj: unknown,
): z.infer<typeof ActionManifestInputSchema> {
  const result = validateManifest(obj);
  if (!result.success) {
    throw new ManifestValidationError(result.errors.join("; "), result.errors);
  }
  return result.data;
}

export function serializeManifestColumns(columns: {
  input_schema: InputSchema;
  execution_plan: ExecutionPlan;
  verify_rules: VerifyRules;
}): SerializedManifestColumns {
  const validInput = InputSchemaSchema.parse(columns.input_schema);
  const validPlan = ExecutionPlanSchema.parse(columns.execution_plan);
  const validRules = VerifyRulesSchema.parse(columns.verify_rules);

  return {
    input_schema: JSON.stringify(validInput),
    execution_plan: JSON.stringify(validPlan),
    verify_rules: JSON.stringify(validRules),
  };
}

export function safeJsonParse<T>(raw: string, fieldName: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new ManifestValidationError(
      `Invalid JSON in column "${fieldName}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function deserializeManifestRow(
  row: ActionManifestDbRow,
): ActionManifest {
  const parsed = {
    id: row.id,
    site_id: row.site_id,
    action_name: row.action_name,
    version: row.version,
    side_effect: row.side_effect,
    requires_auth: Boolean(row.requires_auth),
    status: row.status,
    input_schema: safeJsonParse<unknown>(row.input_schema, "input_schema"),
    execution_plan: safeJsonParse<unknown>(
      row.execution_plan,
      "execution_plan",
    ),
    verify_rules: safeJsonParse<unknown>(row.verify_rules, "verify_rules"),
    drift_score: Number(row.drift_score),
    created_at: row.created_at,
  };

  const result = ActionManifestSchema.safeParse(parsed);
  if (!result.success) {
    const errors = formatZodIssues(result.error);
    throw new ManifestValidationError(
      `Corrupt ActionManifest row (${row.id}): ${errors.join("; ")}`,
      errors,
    );
  }
  return result.data;
}

export function jsonSchemaPropertyToZod(prop: JsonSchemaProperty): z.ZodTypeAny {
  let schema: z.ZodTypeAny;

  switch (prop.type) {
    case "string": {
      let s = z.string();
      if (prop.minLength !== undefined) s = s.min(prop.minLength);
      if (prop.maxLength !== undefined) s = s.max(prop.maxLength);
      if (prop.pattern !== undefined) s = s.regex(new RegExp(prop.pattern));
      schema = s;
      break;
    }
    case "integer": {
      let n = z.number().int();
      if (prop.minimum !== undefined) n = n.min(prop.minimum);
      if (prop.maximum !== undefined) n = n.max(prop.maximum);
      schema = n;
      break;
    }
    case "number": {
      let n = z.number();
      if (prop.minimum !== undefined) n = n.min(prop.minimum);
      if (prop.maximum !== undefined) n = n.max(prop.maximum);
      schema = n;
      break;
    }
    case "boolean": {
      schema = z.boolean();
      break;
    }
    case "array": {
      const itemSchema = prop.items
        ? jsonSchemaPropertyToZod(prop.items)
        : z.unknown();
      schema = z.array(itemSchema);
      break;
    }
    case "object": {
      if (prop.properties) {
        const shape: Record<string, z.ZodTypeAny> = {};
        const req = new Set(prop.required ?? []);
        for (const [k, child] of Object.entries(prop.properties)) {
          const childZod = jsonSchemaPropertyToZod(child);
          shape[k] = req.has(k) ? childZod : childZod.optional();
        }
        schema = z.object(shape);
      } else {
        schema = z.record(z.string(), z.unknown());
      }
      break;
    }
  }

  if (prop.enum && prop.enum.length > 0) {
    const allowed = prop.enum;
    schema = schema.refine((val) => allowed.includes(val as never), {
      message: `Must be one of: ${allowed.map((v) => JSON.stringify(v)).join(", ")}`,
    });
  }

  if (prop.description) {
    schema = schema.describe(prop.description);
  }

  if (prop.default !== undefined) {
    schema = schema.default(prop.default);
  }

  return schema;
}

export function inputSchemaToZodShape(
  inputSchema: InputSchema,
): Record<string, z.ZodTypeAny> {
  const requiredSet = new Set(inputSchema.required ?? []);
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [key, prop] of Object.entries(inputSchema.properties)) {
    const base = jsonSchemaPropertyToZod(prop);
    if (requiredSet.has(key) && prop.default === undefined) {
      shape[key] = base;
    } else if (prop.default !== undefined) {
      shape[key] = base;
    } else {
      shape[key] = base.optional();
    }
  }

  return shape;
}

export function inputSchemaToZod(inputSchema: InputSchema): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const shape = inputSchemaToZodShape(inputSchema);
  const obj = z.object(shape);
  if (inputSchema.additionalProperties === false) {
    return obj.strict();
  }
  return obj.passthrough();
}

export function validateActionInput(
  inputSchema: InputSchema,
  args: unknown,
): ValidationResult<Record<string, unknown>> {
  const validator = inputSchemaToZod(inputSchema);
  const result = validator.safeParse(args ?? {});
  if (!result.success) {
    return {
      success: false,
      errors: formatZodIssues(result.error),
    };
  }
  return {
    success: true,
    data: result.data as Record<string, unknown>,
  };
}

export function extractDefaultInput(
  inputSchema: InputSchema,
): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(inputSchema.properties)) {
    if (prop.default !== undefined) {
      defaults[key] = prop.default;
    }
  }
  return defaults;
}
