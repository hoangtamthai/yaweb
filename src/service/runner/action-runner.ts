import crypto from "node:crypto";
import type { Browser } from "playwright";
import type { DatabaseHandle } from "../../db/client.js";
import {
  acquireIdempotencyLock,
  completeIdempotencyKey,
  failIdempotencyKey,
  getLatestPublishedManifest,
  getManifestWithSiteById,
  insertExecutionReceipt,
  type ManifestWithSite,
} from "../../db/queries.js";
import {
  validateActionInput,
  type ActionManifest,
  type ExecutionMode,
} from "../../lib/manifest-schema.js";
import { canonicalHash, signReceiptPayload } from "../../utils/crypto.js";
import { ENV } from "../../utils/env.js";
import {
  ApprovalRequiredError,
  InputValidationError,
  ManifestNotFoundError,
} from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import { executeHttpPlan, type AuthCredentials } from "./http-executor.js";
import { executePlaywrightPlan } from "./playwright-executor.js";
import { verifyRules, type RuleVerificationOutcome } from "./verifier.js";

const logger = new Logger("RUNNER");

export interface ActionRunnerOptions {
  approvalToken?: string | undefined;
  signingSecret?: string | undefined;
  idempotencyTtlSeconds?: number | undefined;
  defaultTimeoutMs?: number | undefined;
  browser?: Browser | undefined;
}

export interface ExecuteActionRequest {
  manifestId?: string | undefined;
  domain?: string | undefined;
  actionName?: string | undefined;
  input?: Record<string, unknown> | undefined;
  actorId?: string | undefined;
  idempotencyKey?: string | undefined;
  approvalToken?: string | undefined;
  credentials?: AuthCredentials | undefined;
  allowUnpublished?: boolean | undefined;
}

export interface ExecutionVerifyDetails {
  rules: RuleVerificationOutcome[];
  fallbackUsed: boolean;
  fallbackReason?: string | undefined;
  httpStatus?: number | undefined;
  finalUrl?: string | undefined;
  snapshot?: {
    title: string;
    url: string;
    headings: string[];
  } | undefined;
  signature: string;
}

export interface ExecutionResult {
  receiptId: string;
  manifestId: string;
  manifestVersion: number;
  domain: string;
  actionName: string;
  executionMode: ExecutionMode;
  verified: boolean;
  replayed: boolean;
  durationMs: number;
  data: unknown;
  verifyDetails: ExecutionVerifyDetails;
  signature: string;
  errorMessage: string | null;
}

export class ActionRunner {
  private readonly handle: DatabaseHandle;
  private readonly approvalToken: string;
  private readonly signingSecret: string;
  private readonly idempotencyTtlSeconds: number;
  private readonly defaultTimeoutMs: number;
  private readonly browser?: Browser | undefined;

  constructor(handle: DatabaseHandle, options: ActionRunnerOptions = {}) {
    this.handle = handle;
    this.approvalToken = options.approvalToken ?? ENV.MCP_AUTH_TOKEN;
    this.signingSecret = options.signingSecret ?? ENV.VAULT_ENCRYPTION_KEY;
    this.idempotencyTtlSeconds =
      options.idempotencyTtlSeconds ?? ENV.IDEMPOTENCY_TTL_SECONDS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? ENV.EXECUTION_TIMEOUT_MS;
    this.browser = options.browser;
  }

  private resolveManifest(request: ExecuteActionRequest): ManifestWithSite {
    if (request.manifestId) {
      const found = getManifestWithSiteById(this.handle, request.manifestId);
      if (!found) {
        throw new ManifestNotFoundError(
          `Manifest "${request.manifestId}" not found`,
        );
      }
      if (!request.allowUnpublished && found.manifest.status !== "published") {
        throw new ManifestNotFoundError(
          `Manifest "${request.manifestId}" is in status "${found.manifest.status}" (not published)`,
        );
      }
      return found;
    }

    if (request.domain && request.actionName) {
      const found = getLatestPublishedManifest(
        this.handle,
        request.domain,
        request.actionName,
      );
      if (!found) {
        throw new ManifestNotFoundError(
          `No published manifest found for "${request.domain}.${request.actionName}"`,
        );
      }
      return found;
    }

    throw new ManifestNotFoundError(
      "Must specify either manifestId or (domain + actionName)",
    );
  }

  private enforceApprovalGate(
    manifest: ActionManifest,
    approvalToken?: string,
  ): void {
    if (manifest.side_effect !== "write_irreversible") {
      return;
    }
    if (!approvalToken || approvalToken !== this.approvalToken) {
      throw new ApprovalRequiredError(
        `Action "${manifest.action_name}" has side_effect "write_irreversible" and requires a valid approval token`,
      );
    }
  }

  async execute(request: ExecuteActionRequest): Promise<ExecutionResult> {
    const { manifest, site } = this.resolveManifest(request);

    // 1. Validate inputs against manifest JSON Schema
    const validatedInputRes = validateActionInput(
      manifest.input_schema,
      request.input ?? {},
    );
    if (!validatedInputRes.success) {
      throw new InputValidationError(
        `Invalid arguments for ${site.domain}.${manifest.action_name}: ${validatedInputRes.errors.join("; ")}`,
        validatedInputRes.errors,
      );
    }
    const validatedInput = validatedInputRes.data;

    // 2. Enforce approval gate for write_irreversible actions
    this.enforceApprovalGate(manifest, request.approvalToken);

    const actorId = request.actorId ?? "anonymous";
    const inputHash = canonicalHash(validatedInput);
    const requestHash = canonicalHash({
      manifestId: manifest.id,
      version: manifest.version,
      input: validatedInput,
    });

    // 3. Transactional idempotency check & lock acquisition
    const idempotencyKey = request.idempotencyKey?.trim() || undefined;
    let lockAcquired = false;
    if (idempotencyKey) {
      const lock = acquireIdempotencyLock(this.handle, {
        key: idempotencyKey,
        manifestId: manifest.id,
        requestHash,
        ttlSeconds: this.idempotencyTtlSeconds,
      });
      if (lock.state === "completed") {
        const cached = JSON.parse(lock.responseJson) as ExecutionResult;
        logger.debug(
          `Idempotency hit for key=${idempotencyKey} (${site.domain}.${manifest.action_name})`,
        );
        return {
          ...cached,
          replayed: true,
        };
      }
      lockAcquired = true;
    }

    const startTime = Date.now();
    try {
      let executionMode: ExecutionMode = "api";
      let verified = false;
      let data: unknown = null;
      let errorMessage: string | null = null;
      let ruleResults: RuleVerificationOutcome[] = [];
      let fallbackUsed = false;
      let fallbackReason: string | undefined;
      let httpStatus: number | undefined;
      let finalUrl: string | undefined;
      let snapshot: ExecutionVerifyDetails["snapshot"];

      if (manifest.execution_plan.kind === "http") {
        const httpRes = await executeHttpPlan(
          manifest.execution_plan,
          validatedInput,
          {
            authType: site.authType,
            credentials: request.credentials,
            defaultTimeoutMs: this.defaultTimeoutMs,
          },
        );
        executionMode = "api";
        httpStatus = httpRes.status;
        finalUrl = httpRes.finalUrl;
        data = httpRes.json !== undefined ? httpRes.json : httpRes.text;

        const httpVerification = await verifyRules(manifest.verify_rules, {
          httpStatus: httpRes.status,
          jsonBody: httpRes.json,
          finalUrl: httpRes.finalUrl,
        });

        ruleResults = httpVerification.results;
        verified = !httpRes.error && httpVerification.verified;
        errorMessage = httpRes.error ?? httpVerification.failureSummary;

        // API-first fallback-to-Playwright when HTTP fails or drifts
        if (!verified && manifest.execution_plan.fallback) {
          fallbackUsed = true;
          fallbackReason =
            errorMessage ?? "Primary HTTP execution failed verification";
          logger.warn(
            `HTTP drift for ${site.domain}.${manifest.action_name} (${fallbackReason}); falling back to Playwright`,
          );

          const pwRes = await executePlaywrightPlan(
            manifest.execution_plan.fallback,
            validatedInput,
            manifest.verify_rules,
            {
              browser: this.browser,
              defaultTimeoutMs: this.defaultTimeoutMs,
            },
          );
          executionMode = "browser";
          httpStatus = pwRes.httpStatus;
          finalUrl = pwRes.finalUrl;
          data = pwRes.extracted;
          snapshot = pwRes.snapshot;
          ruleResults = pwRes.verification.results;
          verified = pwRes.ok;
          errorMessage = pwRes.error ?? pwRes.verification.failureSummary;
        }
      } else {
        const pwRes = await executePlaywrightPlan(
          manifest.execution_plan,
          validatedInput,
          manifest.verify_rules,
          {
            browser: this.browser,
            defaultTimeoutMs: this.defaultTimeoutMs,
          },
        );
        executionMode = "browser";
        httpStatus = pwRes.httpStatus;
        finalUrl = pwRes.finalUrl;
        data = pwRes.extracted;
        snapshot = pwRes.snapshot;
        ruleResults = pwRes.verification.results;
        verified = pwRes.ok;
        errorMessage = pwRes.error ?? pwRes.verification.failureSummary;
      }

      const durationMs = Date.now() - startTime;
      const receiptId = crypto.randomUUID();
      const signature = signReceiptPayload(
        {
          receiptId,
          manifestId: manifest.id,
          manifestVersion: manifest.version,
          actorId,
          inputHash,
          executionMode,
          verified,
          rules: ruleResults.map((r) => ({
            kind: r.rule.kind,
            passed: r.passed,
          })),
        },
        this.signingSecret,
      );

      const verifyDetails: ExecutionVerifyDetails = {
        rules: ruleResults,
        fallbackUsed,
        ...(fallbackReason ? { fallbackReason } : {}),
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(finalUrl ? { finalUrl } : {}),
        ...(snapshot ? { snapshot } : {}),
        signature,
      };

      // 4. Write immutable execution receipt
      insertExecutionReceipt(this.handle, {
        id: receiptId,
        manifestId: manifest.id,
        manifestVer: manifest.version,
        idempotencyKey: idempotencyKey ?? null,
        actorId,
        inputHash,
        executionMode,
        verified,
        verifyDetails,
        durationMs,
        errorMessage,
      });

      const result: ExecutionResult = {
        receiptId,
        manifestId: manifest.id,
        manifestVersion: manifest.version,
        domain: site.domain,
        actionName: manifest.action_name,
        executionMode,
        verified,
        replayed: false,
        durationMs,
        data,
        verifyDetails,
        signature,
        errorMessage,
      };

      if (lockAcquired && idempotencyKey) {
        completeIdempotencyKey(
          this.handle,
          idempotencyKey,
          JSON.stringify(result),
        );
      }

      return result;
    } catch (err) {
      if (lockAcquired && idempotencyKey) {
        failIdempotencyKey(
          this.handle,
          idempotencyKey,
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      throw err;
    }
  }
}
