import { describe, expect, it } from "vitest";
import {
  deserializeManifestRow,
  extractDefaultInput,
  parseManifest,
  serializeManifestColumns,
  validateActionInput,
  validateManifest,
  type ActionManifestDbRow,
} from "./manifest-schema.js";

describe("ActionManifest schema & validator", () => {
  const validHttpManifest = {
    site_id: "11111111-1111-4111-8111-111111111111",
    action_name: "create_booking",
    version: 1,
    side_effect: "write_reversible" as const,
    requires_auth: false,
    status: "published" as const,
    input_schema: {
      type: "object" as const,
      properties: {
        guest_name: { type: "string" as const, minLength: 2 },
        guests: { type: "integer" as const, minimum: 1, default: 2 },
        tier: { type: "string" as const, enum: ["standard", "vip"] },
      },
      required: ["guest_name"],
      additionalProperties: false,
    },
    execution_plan: {
      kind: "http" as const,
      method: "POST" as const,
      url: "https://example.com/api/bookings",
      contentType: "json" as const,
      body: {
        guest_name: "{{guest_name}}",
        guests: "{{guests}}",
      },
      fallback: {
        kind: "playwright" as const,
        url: "https://example.com/bookings/new",
        steps: [
          {
            action: "fill" as const,
            locator: { strategy: "label" as const, text: "Guest Name" },
            value: "{{guest_name}}",
          },
          {
            action: "click" as const,
            locator: { strategy: "role" as const, role: "button", name: "Book" },
          },
        ],
      },
    },
    verify_rules: [
      { kind: "http_status" as const, expected: [200, 201] },
      { kind: "json_path_equals" as const, path: "$.status", expected: "confirmed" },
    ],
  };

  it("validates a valid HTTP manifest with Playwright fallback", () => {
    const res = validateManifest(validHttpManifest);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.action_name).toBe("create_booking");
      expect(res.data.drift_score).toBe(0);
    }
  });

  it("validates a pure Playwright manifest with DOM & URL verification rules", () => {
    const res = validateManifest({
      site_id: "11111111-1111-4111-8111-111111111111",
      action_name: "search_catalog",
      version: 2,
      side_effect: "read",
      status: "verified",
      input_schema: {
        type: "object",
        properties: {
          q: { type: "string", default: "keyboard" },
        },
        required: ["q"],
      },
      execution_plan: {
        kind: "playwright",
        url: "https://shop.example.com",
        steps: [
          {
            action: "fill",
            locator: { strategy: "placeholder", text: "Search" },
            value: "{{q}}",
          },
          {
            action: "press",
            locator: { strategy: "placeholder", text: "Search" },
            key: "Enter",
          },
          {
            action: "extract_text",
            locator: { strategy: "css", selector: ".result-count" },
            as: "count",
          },
        ],
      },
      verify_rules: [
        { kind: "dom_selector_visible", selector: ".results-list", textContains: "results" },
        { kind: "url_matches", pattern: "/search\\?q=" },
      ],
    });
    expect(res.success).toBe(true);
  });

  it("rejects invalid action_name, missing required property, empty verify_rules, and bad regex", () => {
    const badName = validateManifest({
      ...validHttpManifest,
      action_name: "CreateBooking!",
    });
    expect(badName.success).toBe(false);

    const badRequired = validateManifest({
      ...validHttpManifest,
      input_schema: {
        type: "object",
        properties: { a: { type: "string" } },
        required: ["missing_field"],
      },
    });
    expect(badRequired.success).toBe(false);

    const emptyRules = validateManifest({
      ...validHttpManifest,
      verify_rules: [],
    });
    expect(emptyRules.success).toBe(false);

    const badRegex = validateManifest({
      ...validHttpManifest,
      verify_rules: [{ kind: "url_matches", pattern: "[invalid(" }],
    });
    expect(badRegex.success).toBe(false);
  });

  it("serializes and deserializes SQLite TEXT columns cleanly", () => {
    const parsed = parseManifest(validHttpManifest);
    const cols = serializeManifestColumns({
      input_schema: parsed.input_schema,
      execution_plan: parsed.execution_plan,
      verify_rules: parsed.verify_rules,
    });

    const row: ActionManifestDbRow = {
      id: "22222222-2222-4222-8222-222222222222",
      site_id: parsed.site_id,
      action_name: parsed.action_name,
      version: parsed.version,
      side_effect: parsed.side_effect,
      requires_auth: 1,
      status: parsed.status,
      input_schema: cols.input_schema,
      execution_plan: cols.execution_plan,
      verify_rules: cols.verify_rules,
      drift_score: 12.5,
      created_at: "2026-12-25 00:00:00",
    };

    const hydrated = deserializeManifestRow(row);
    expect(hydrated.requires_auth).toBe(true);
    expect(hydrated.execution_plan.kind).toBe("http");
    expect(hydrated.verify_rules).toHaveLength(2);
    expect(hydrated.drift_score).toBe(12.5);
  });

  it("validates runtime action inputs and applies defaults", () => {
    const ok = validateActionInput(validHttpManifest.input_schema, {
      guest_name: "Ada Lovelace",
      tier: "vip",
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.guests).toBe(2);
      expect(ok.data.tier).toBe("vip");
    }

    const badEnum = validateActionInput(validHttpManifest.input_schema, {
      guest_name: "Ada",
      tier: "platinum",
    });
    expect(badEnum.success).toBe(false);

    const extraKey = validateActionInput(validHttpManifest.input_schema, {
      guest_name: "Ada",
      unexpected: true,
    });
    expect(extraKey.success).toBe(false);

    expect(extractDefaultInput(validHttpManifest.input_schema)).toEqual({
      guests: 2,
    });
  });
});
