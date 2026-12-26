import crypto from "node:crypto";
import { openDatabase } from "../src/db/client.js";
import { getLatestPublishedManifest, insertActionManifest, upsertRouteTemplate, upsertSite, } from "../src/db/queries.js";
import { ENV } from "../src/utils/env.js";
import { Logger } from "../src/utils/logger.js";
const logger = new Logger("SEED");
export function seedDatabase(handle, baseUrl) {
    const owned = !handle;
    const dbHandle = handle ?? openDatabase();
    const origin = baseUrl ?? `http://${ENV.DOMAIN}:${ENV.PORT}`;
    try {
        const site = upsertSite(dbHandle, {
            id: crypto.randomUUID(),
            domain: "demo.yaweb.local",
            displayName: "Yaweb Demo Store",
            authType: "none",
            status: "active",
        });
        upsertRouteTemplate(dbHandle, {
            id: crypto.randomUUID(),
            siteId: site.id,
            pattern: "/demo/items/{id}",
            sampleUrl: `${origin}/demo/items/42`,
            requiresAuth: false,
        });
        upsertRouteTemplate(dbHandle, {
            id: crypto.randomUUID(),
            siteId: site.id,
            pattern: "/demo/bookings",
            sampleUrl: `${origin}/demo/bookings`,
            requiresAuth: false,
        });
        upsertRouteTemplate(dbHandle, {
            id: crypto.randomUUID(),
            siteId: site.id,
            pattern: "/demo/payments/charge",
            sampleUrl: `${origin}/demo/payments/charge`,
            requiresAuth: false,
        });
        const manifestIds = [];
        // 1. Sample READ action
        const existingRead = getLatestPublishedManifest(dbHandle, site.domain, "get_item");
        if (existingRead) {
            manifestIds.push(existingRead.manifest.id);
        }
        else {
            const readManifest = insertActionManifest(dbHandle, {
                id: crypto.randomUUID(),
                site_id: site.id,
                action_name: "get_item",
                version: 1,
                side_effect: "read",
                requires_auth: false,
                status: "published",
                input_schema: {
                    type: "object",
                    description: "Fetch an item from the Yaweb Demo Store by ID",
                    properties: {
                        id: {
                            type: "string",
                            description: "Item identifier",
                            default: "42",
                            minLength: 1,
                        },
                    },
                    required: ["id"],
                    additionalProperties: false,
                },
                execution_plan: {
                    kind: "http",
                    method: "GET",
                    url: `${origin}/demo/items/{{id}}`,
                    headers: {
                        Accept: "application/json",
                    },
                    timeoutMs: 10000,
                },
                verify_rules: [
                    { kind: "http_status", expected: 200 },
                    { kind: "json_path_equals", path: "$.ok", expected: true },
                ],
                drift_score: 0,
            });
            manifestIds.push(readManifest.id);
            logger.log(`Seeded read action: ${site.domain}.get_item (${readManifest.id})`);
        }
        // 2. Sample WRITE_REVERSIBLE action
        const existingWrite = getLatestPublishedManifest(dbHandle, site.domain, "create_booking");
        if (existingWrite) {
            manifestIds.push(existingWrite.manifest.id);
        }
        else {
            const writeManifest = insertActionManifest(dbHandle, {
                id: crypto.randomUUID(),
                site_id: site.id,
                action_name: "create_booking",
                version: 1,
                side_effect: "write_reversible",
                requires_auth: false,
                status: "published",
                input_schema: {
                    type: "object",
                    description: "Create a reservation booking in the Yaweb Demo Store",
                    properties: {
                        guest_name: {
                            type: "string",
                            description: "Full name of the guest",
                            minLength: 1,
                        },
                        date: {
                            type: "string",
                            description: "Reservation date in YYYY-MM-DD format",
                            pattern: "^\\d{4}-\\d{2}-\\d{2}$",
                        },
                        guests: {
                            type: "integer",
                            description: "Number of guests",
                            minimum: 1,
                            maximum: 20,
                            default: 2,
                        },
                    },
                    required: ["guest_name", "date"],
                    additionalProperties: false,
                },
                execution_plan: {
                    kind: "http",
                    method: "POST",
                    url: `${origin}/demo/bookings`,
                    headers: {
                        Accept: "application/json",
                    },
                    contentType: "json",
                    body: {
                        guest_name: "{{guest_name}}",
                        date: "{{date}}",
                        guests: "{{guests}}",
                    },
                    timeoutMs: 10000,
                },
                verify_rules: [
                    { kind: "http_status", expected: [200, 201] },
                    { kind: "json_path_equals", path: "$.status", expected: "confirmed" },
                ],
                drift_score: 0,
            });
            manifestIds.push(writeManifest.id);
            logger.log(`Seeded write action: ${site.domain}.create_booking (${writeManifest.id})`);
        }
        // 3. Sample WRITE_IRREVERSIBLE action (guarded by approval gate)
        const existingCharge = getLatestPublishedManifest(dbHandle, site.domain, "charge_payment");
        if (existingCharge) {
            manifestIds.push(existingCharge.manifest.id);
        }
        else {
            const chargeManifest = insertActionManifest(dbHandle, {
                id: crypto.randomUUID(),
                site_id: site.id,
                action_name: "charge_payment",
                version: 1,
                side_effect: "write_irreversible",
                requires_auth: false,
                status: "published",
                input_schema: {
                    type: "object",
                    description: "Submit an irreversible payment charge (requires explicit approval token)",
                    properties: {
                        order_id: {
                            type: "string",
                            description: "Order ID to charge",
                            minLength: 1,
                        },
                        amount_cents: {
                            type: "integer",
                            description: "Charge amount in cents",
                            minimum: 1,
                        },
                        currency: {
                            type: "string",
                            enum: ["USD", "EUR", "GBP"],
                            default: "USD",
                        },
                    },
                    required: ["order_id", "amount_cents"],
                    additionalProperties: false,
                },
                execution_plan: {
                    kind: "http",
                    method: "POST",
                    url: `${origin}/demo/payments/charge`,
                    contentType: "json",
                    body: {
                        order_id: "{{order_id}}",
                        amount_cents: "{{amount_cents}}",
                        currency: "{{currency}}",
                    },
                    timeoutMs: 10000,
                },
                verify_rules: [
                    { kind: "http_status", expected: [200, 201] },
                    { kind: "json_path_equals", path: "$.charged", expected: true },
                ],
                drift_score: 0,
            });
            manifestIds.push(chargeManifest.id);
            logger.log(`Seeded irreversible action: ${site.domain}.charge_payment (${chargeManifest.id})`);
        }
        return {
            siteId: site.id,
            domain: site.domain,
            manifestIds,
            databasePath: dbHandle.path,
        };
    }
    finally {
        if (owned) {
            dbHandle.close();
        }
    }
}
const isDirectExecution = process.argv[1] &&
    import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));
if (isDirectExecution) {
    const result = seedDatabase();
    logger.log(`Seed complete | DB: ${result.databasePath} | Site: ${result.domain} | Manifests: ${result.manifestIds.length}`);
}
//# sourceMappingURL=seed.js.map