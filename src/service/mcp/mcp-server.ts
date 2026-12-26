import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { DatabaseHandle } from "../../db/client.js";
import {
  listPublishedManifestsWithSite,
  listReceipts,
  listSites,
  type ManifestWithSite,
} from "../../db/queries.js";
import { ENV } from "../../utils/env.js";
import { YawebError } from "../../utils/error.js";
import { Logger } from "../../utils/logger.js";
import {
  ActionRunner,
  type ActionRunnerOptions,
} from "../runner/action-runner.js";

const logger = new Logger("MCP");

export interface YawebMcpServerOptions extends ActionRunnerOptions {
  name?: string | undefined;
  version?: string | undefined;
  refreshIntervalMs?: number | undefined;
  defaultActorId?: string | undefined;
}

function buildToolDefinition(entry: ManifestWithSite): Tool {
  const { manifest, site } = entry;
  const toolName = `${site.domain}.${manifest.action_name}`;

  const properties: Record<string, object> = {
    ...manifest.input_schema.properties,
  };

  if (manifest.side_effect !== "read") {
    properties._idempotency_key = {
      type: "string",
      description:
        "Optional idempotency key to guarantee at-most-once write execution",
    };
  }
  if (manifest.side_effect === "write_irreversible") {
    properties._approval_token = {
      type: "string",
      description:
        "Required explicit approval token for write_irreversible actions",
    };
  }

  const baseDesc =
    manifest.input_schema.description ??
    `Execute ${manifest.action_name} on ${site.displayName}`;
  const description = `[${manifest.side_effect}] ${baseDesc} (v${manifest.version}, drift: ${manifest.drift_score}%)`;

  return {
    name: toolName,
    description,
    inputSchema: {
      type: "object",
      properties,
      ...(manifest.input_schema.required &&
      manifest.input_schema.required.length > 0
        ? { required: manifest.input_schema.required }
        : {}),
    },
    annotations: {
      title: `${site.displayName}: ${manifest.action_name}`,
      readOnlyHint: manifest.side_effect === "read",
      destructiveHint: manifest.side_effect === "write_irreversible",
      idempotentHint: manifest.side_effect === "read",
      openWorldHint: true,
    },
  };
}

export class YawebMcpServer {
  public readonly server: Server;
  private readonly handle: DatabaseHandle;
  private readonly runner: ActionRunner;
  private readonly refreshIntervalMs: number;
  private readonly defaultActorId: string;
  private readonly registry = new Map<string, ManifestWithSite>();
  private lastSignature = "";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private connected = false;

  constructor(handle: DatabaseHandle, options: YawebMcpServerOptions = {}) {
    this.handle = handle;
    this.runner = new ActionRunner(handle, options);
    this.refreshIntervalMs =
      options.refreshIntervalMs ?? ENV.MCP_REFRESH_INTERVAL_MS;
    this.defaultActorId = options.defaultActorId ?? "mcp-agent";

    this.server = new Server(
      {
        name: options.name ?? "yaweb",
        version: options.version ?? "0.1.0",
      },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: {},
        },
      },
    );

    this.refreshTools();
    this.bindHandlers();
  }

  public refreshTools(): { count: number; changed: boolean } {
    const published = listPublishedManifestsWithSite(this.handle);
    this.registry.clear();

    const sigParts: string[] = [];
    for (const item of published) {
      const toolName = `${item.site.domain}.${item.manifest.action_name}`;
      this.registry.set(toolName, item);
      sigParts.push(
        `${toolName}@${item.manifest.id}:${item.manifest.version}:${item.manifest.drift_score}`,
      );
    }

    const nextSignature = sigParts.sort().join("|");
    const changed = nextSignature !== this.lastSignature;
    this.lastSignature = nextSignature;

    if (changed) {
      logger.debug(`MCP tool catalog refreshed (${this.registry.size} tools)`);
      if (this.connected) {
        this.server.sendToolListChanged().catch((err) => {
          logger.warn(
            `Failed to emit tools/list_changed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
    }

    return { count: this.registry.size, changed };
  }

  public getRegisteredToolNames(): string[] {
    return Array.from(this.registry.keys()).sort();
  }

  public startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      try {
        this.refreshTools();
      } catch (err) {
        logger.error(
          `MCP refresh error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }, this.refreshIntervalMs);
    this.pollTimer.unref?.();
  }

  public stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public markConnected(connected: boolean): void {
    this.connected = connected;
  }

  private bindHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      this.refreshTools();
      const tools = Array.from(this.registry.values()).map(buildToolDefinition);
      return { tools };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      this.refreshTools();
      const toolName = request.params.name;
      const entry = this.registry.get(toolName);

      if (!entry) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  error: "TOOL_NOT_FOUND",
                  message: `No published action found for tool "${toolName}"`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const rawArgs = (request.params.arguments ?? {}) as Record<
        string,
        unknown
      >;
      const meta = (request.params._meta ?? {}) as Record<string, unknown>;

      const idempotencyKey =
        typeof rawArgs._idempotency_key === "string"
          ? rawArgs._idempotency_key
          : typeof meta.idempotencyKey === "string"
            ? meta.idempotencyKey
            : undefined;

      const approvalToken =
        typeof rawArgs._approval_token === "string"
          ? rawArgs._approval_token
          : typeof meta.approvalToken === "string"
            ? meta.approvalToken
            : undefined;

      const actorId =
        typeof rawArgs._actor_id === "string"
          ? rawArgs._actor_id
          : typeof meta.actorId === "string"
            ? meta.actorId
            : this.defaultActorId;

      const cleanInput: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawArgs)) {
        if (!k.startsWith("_")) {
          cleanInput[k] = v;
        }
      }

      try {
        const result = await this.runner.execute({
          manifestId: entry.manifest.id,
          input: cleanInput,
          actorId,
          idempotencyKey,
          approvalToken,
        });

        return {
          isError: !result.verified,
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err) {
        const payload =
          err instanceof YawebError
            ? {
                error: err.name,
                statusCode: err.statusCode,
                message: err.message,
                details: err.details,
              }
            : {
                error: "EXECUTION_FAILED",
                message: err instanceof Error ? err.message : String(err),
              };
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      }
    });

    this.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [
        {
          uri: "yaweb://sites",
          name: "Indexed Sites",
          description: "All sites indexed in the SQLite action registry",
          mimeType: "application/json",
        },
        {
          uri: "yaweb://receipts/recent",
          name: "Recent Execution Receipts",
          description: "Most recent 20 signed execution & verification receipts",
          mimeType: "application/json",
        },
      ],
    }));

    this.server.setRequestHandler(
      ReadResourceRequestSchema,
      async (request) => {
        const uri = request.params.uri;
        if (uri === "yaweb://sites") {
          const allSites = listSites(this.handle);
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(allSites, null, 2),
              },
            ],
          };
        }
        if (uri === "yaweb://receipts/recent") {
          const recent = listReceipts(this.handle, { limit: 20 });
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(recent, null, 2),
              },
            ],
          };
        }
        throw new Error(`Unknown MCP resource URI: ${uri}`);
      },
    );
  }
}
