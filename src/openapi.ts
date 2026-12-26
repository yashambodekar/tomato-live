import type { Express } from "express";
import swagger from "swagger-ui-express";
type Schema = Record<string, unknown>;
const text = { type: "string" },
  uuid = { ...text, format: "uuid" },
  int = { type: "integer" },
  amount = { ...int, minimum: 1, maximum: 1e9 },
  number = { type: "number" };
const array = (items: Schema) => ({ type: "array", items });
const object = (properties: Schema, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
});
const point = object({
  lat: { ...number, minimum: -85.05112878, maximum: 85.05112878 },
  lng: { ...number, minimum: -180, maximum: 180 },
});
const actor = { id: uuid, token: text };
const status = {
  ...text,
  enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
};
const order = object({
  id: uuid,
  customer_id: uuid,
  restaurant_id: uuid,
  total: amount,
  status,
  payment_status: text,
  dispatch_status: text,
  rider_id: { ...uuid, nullable: true },
  lat: number,
  lng: number,
  created_at: text,
  status_at: text,
  updated_at: text,
});
const fix = object({
  ...point.properties,
  timestamp: { ...text, format: "date-time" },
});
const snapshot = {
  order_id: uuid,
  status,
  payment_status: text,
  dispatch_status: text,
  rider_id: { ...uuid, nullable: true },
  rider_location: { ...fix, nullable: true },
  eta_minutes: { ...int, nullable: true },
  timestamp: text,
  status_at: text,
};
const json = (schema: Schema) => ({ "application/json": { schema } });
const paths: Record<string, unknown> = {};
function route(
  method: string,
  path: string,
  summary: string,
  result: Schema,
  body?: Schema,
  header?: string,
  publicRoute = false,
) {
  const parameters: Schema[] = Array.from(path.matchAll(/\{(\w+)\}/g), (m) => ({
    in: "path",
    name: m[1],
    required: true,
    schema: uuid,
  }));
  if (header)
    parameters.push({
      in: "header",
      name: header,
      required: true,
      schema: text,
    });
  const stream = path.endsWith("/track");
  const success = {
    description: stream
      ? "Named snapshot and update events. Each data line is JSON."
      : "Success",
    content: stream
      ? { "text/event-stream": { schema: result } }
      : json(result),
  };
  paths[path] = {
    [method]: {
      summary,
      parameters,
      security: publicRoute ? [] : [{ bearer: [] }],
      ...(body ? { requestBody: { required: true, content: json(body) } } : {}),
      responses: {
        200: success,
        ...(path === "/api/orders" ? { 201: success } : {}),
        default: {
          description:
            "Validation, authorization, not found, state conflict, rate limit or server error",
          content: json(
            object({ error: object({ code: text, message: text }) }),
          ),
        },
      },
    },
  };
}
route(
  "get",
  "/health",
  "Liveness",
  object({ ok: { type: "boolean" } }),
  undefined,
  undefined,
  true,
);
route(
  "get",
  "/ready",
  "PostgreSQL and Redis readiness",
  object({ ready: { type: "boolean" } }),
  undefined,
  undefined,
  true,
);
const count = { ...int, minimum: 0, maximum: 1000 };
route(
  "post",
  "/api/eval/actors",
  "Provision evaluation identities when ENABLE_EVAL=true",
  object({
    riders: array(object({ ...actor, capacity: int })),
    restaurants: array(object(actor)),
    customers: array(object(actor)),
  }),
  object(
    {
      riders: count,
      restaurants: count,
      customers: count,
      near: point,
      rider_capacity: { ...int, minimum: 1, maximum: 20, default: 2 },
    },
    ["riders", "restaurants", "customers", "near"],
  ),
  undefined,
  true,
);
route(
  "post",
  "/api/orders",
  "Customer • create once per key, totals in paise",
  order,
  {
    ...object(
      {
        restaurant_id: uuid,
        delivery_location: point,
        total: amount,
        items: {
          ...array(
            object({
              name: text,
              quantity: { ...int, minimum: 1 },
              unit_price: amount,
            }),
          ),
          minItems: 1,
          maxItems: 100,
        },
      },
      ["restaurant_id", "delivery_location"],
    ),
    anyOf: [{ required: ["total"] }, { required: ["items"] }],
  },
  "Idempotency-Key",
);
route(
  "get",
  "/api/orders/{id}",
  "Read an owned order or inspect as admin",
  order,
);
route(
  "post",
  "/api/orders/{id}/status",
  "Restaurant accepts or marks ready, rider picks up or delivers, cancellation per role",
  order,
  object({ status: { ...status, enum: status.enum.slice(1) } }),
);
route(
  "post",
  "/api/riders/{id}/location",
  "Rider • update own position and refresh heartbeat",
  fix,
  point,
);
route(
  "get",
  "/api/riders/{id}/offers",
  "Rider • list own unexpired offers",
  object({ offers: array(object({ offer_id: uuid, order_id: uuid })) }),
);
route(
  "post",
  "/api/riders/{id}/offers/{offerId}/accept",
  "Rider • accept a pending offer before the deadline",
  order,
);
route(
  "get",
  "/api/orders/{id}/track",
  "Customer or admin • SSE snapshot and updates",
  object(snapshot),
);
route(
  "post",
  "/api/payments/webhook",
  "Provider • t=unix_seconds,v1=hex HMAC-SHA256 of timestamp, dot and raw JSON",
  object({ received: { type: "boolean" } }),
  object({
    id: text,
    type: { ...text, enum: ["payment.succeeded"] },
    data: object({ order_id: uuid, amount }),
  }),
  "X-Signature",
  true,
);
route(
  "post",
  "/api/support/ask",
  "Customer or admin • grounded support and operational classification",
  object({
    ...snapshot,
    answer: text,
    delay_reason: text,
    source: text,
    tool: text,
  }),
  object({ order_id: uuid, question: text }),
);
route(
  "post",
  "/api/ops/surge",
  "Admin • local demand and online capacity",
  object({
    demand: int,
    slots: int,
    ratio: { ...number, nullable: true },
    surge: { type: "boolean" },
    radius_km: number,
  }),
  point,
);
export const spec = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live",
    version: "1.0.0",
    description:
      "Supply a Bearer JWT from the evaluator or a trusted issuer. Coordinates are decimal degrees. Amounts are integer INR paise.",
  },
  paths,
  components: {
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    },
  },
};
export function docs(app: Express) {
  app.get("/openapi.json", (_, res) => {
    res.json(spec);
  });
  app.get("/docs", (_, res) => {
    res.send(
      swagger
        .generateHTML(spec)
        .replace("<head>", '<head><base href="/docs/">'),
    );
  });
  app.use("/docs", swagger.serve, swagger.setup(spec));
}
