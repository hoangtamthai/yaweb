import crypto from "node:crypto";
import { Hono } from "hono";

const DEMO_ITEMS: Record<string, { id: string; name: string; priceCents: number; inStock: boolean }> = {
  "42": {
    id: "42",
    name: "Mechanical Action Keyboard",
    priceCents: 14900,
    inStock: true,
  },
  "101": {
    id: "101",
    name: "SQLite WAL Pocket Guide",
    priceCents: 2900,
    inStock: true,
  },
};

export function createDemoRouter(): Hono {
  const demo = new Hono();

  demo.get("/items/:id", (c) => {
    const id = c.req.param("id");
    const item = DEMO_ITEMS[id] ?? {
      id,
      name: `Demo Item #${id}`,
      priceCents: 1999,
      inStock: true,
    };
    return c.json({ ok: true, item });
  });

  demo.post("/bookings", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return c.json(
      {
        ok: true,
        status: "confirmed",
        booking_id: `bk_${crypto.randomBytes(4).toString("hex")}`,
        guest_name: body.guest_name ?? "Guest",
        date: body.date ?? new Date().toISOString().slice(0, 10),
        guests: Number(body.guests ?? 2),
      },
      201,
    );
  });

  demo.post("/payments/charge", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return c.json(
      {
        ok: true,
        charged: true,
        charge_id: `ch_${crypto.randomBytes(4).toString("hex")}`,
        order_id: body.order_id ?? "unknown",
        amount_cents: Number(body.amount_cents ?? 0),
        currency: body.currency ?? "USD",
      },
      201,
    );
  });

  return demo;
}
