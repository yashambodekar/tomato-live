import "dotenv/config";
import { z } from "zod";
import { Redis } from "ioredis";
import { pino } from "pino";
import { PrismaClient, Prisma } from "@prisma/client";
import type { ErrorRequestHandler } from "express";

export const env = z
  .object({
    DATABASE_URL: z.url(),
    REDIS_URL: z.url(),
    JWT_SECRET: z.string().min(32),
    PAYMENT_WEBHOOK_SECRET: z.string().min(12),
    ENABLE_EVAL: z.enum(["true", "false"]).default("false"),
    PORT: z.coerce.number().int().positive().default(3000),
    RADIUS_KM: z.coerce.number().positive().default(5),
    ROAD_FACTOR: z.coerce.number().min(1).default(1.3),
    SPEED_KMH: z.coerce.number().positive().default(22),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z
      .string()
      .regex(/^[\w.-]+$/)
      .default("gemini-2.5-flash"),
  })
  .parse(process.env);
import { PrismaPg } from "@prisma/adapter-pg";
export const db = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: env.DATABASE_URL,
    max: 20,
    connectionTimeoutMillis: 4000,
    statement_timeout: 8000,
  }),
  transactionOptions: { maxWait: 5000, timeout: 10000 },
});
export type Tx = Prisma.TransactionClient;
export const log = pino();
export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 1,
  commandTimeout: 2500,
});
redis.on("error", (err) => log.error({ err }, "Redis connection"));
export const id = z.uuid();
export const point = z.object({
  lat: z.number().min(-85.05112878).max(85.05112878),
  lng: z.number().min(-180).max(180),
});
export type Point = z.infer<typeof point>;
export class Fault extends Error {
  constructor(
    public status: number,
    public code: string,
    message = code,
  ) {
    super(message);
  }
}
export function ensure(ok: unknown, status: number, code: string): asserts ok {
  if (!ok) throw new Fault(status, code);
}
export const errors: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  let fault = err;
  if (err instanceof z.ZodError)
    fault = new Fault(
      400,
      "INVALID_INPUT",
      err.issues.map((i) => i.path.join(".") + " " + i.message).join(", "),
    );
  else if (err.type === "entity.parse.failed")
    fault = new Fault(400, "INVALID_JSON");
  else if (err.type === "entity.too.large")
    fault = new Fault(413, "BODY_TOO_LARGE");
  else if (!(err instanceof Fault)) {
    log.error({ err }, "request failed");
    fault = new Fault(500, "INTERNAL_ERROR");
  }
  res
    .status(fault.status)
    .json({ error: { code: fault.code, message: fault.message } });
};
export async function close() {
  redis.disconnect();
  await db.$disconnect();
}
