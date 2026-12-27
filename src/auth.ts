import jwt from "jsonwebtoken";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { db, ensure, env, id, point, Fault } from "./core.js";
const actor = z.object({
  sub: id,
  role: z.enum(["restaurant", "customer", "rider", "admin"]),
  exp: z.number(),
});
export type Actor = z.infer<typeof actor>;
declare global {
  namespace Express {
    interface Request {
      actor: Actor;
    }
  }
}
export function token(sub: string, role: Actor["role"]) {
  return jwt.sign({ sub, role }, env.JWT_SECRET, {
    algorithm: "HS256",
    issuer: "tomato",
    expiresIn: "12h",
  });
}
export function auth(...roles: Actor["role"][]): RequestHandler {
  return (req, res, next) => {
    try {
      const match = req.get("Authorization")?.match(/^Bearer (\S+)$/i);
      req.actor = actor.parse(
        jwt.verify(match?.[1] ?? "", env.JWT_SECRET, {
          algorithms: ["HS256"],
          issuer: "tomato",
        }),
      );
    } catch {
      return next(new Fault(401, "INVALID_TOKEN"));
    }
    ensure(!roles.length || roles.includes(req.actor.role), 403, "FORBIDDEN");
    next();
  };
}
export const ownRider: RequestHandler = (req, res, next) => {
  ensure(req.actor.sub === id.parse(req.params.id), 403, "NOT_YOUR_RIDER");
  next();
};
const count = z.number().int().min(0).max(1000);
export const provision: RequestHandler = async (req, res) => {
  ensure(env.ENABLE_EVAL === "true", 404, "NOT_FOUND");
  const input = z
    .object({
      riders: count,
      restaurants: count,
      customers: count,
      near: point,
      rider_capacity: z.number().int().min(1).max(20).default(2),
    })
    .parse(req.body);
  const make = (n: number, role: Actor["role"]) =>
    Array.from({ length: n }, () => ({ id: randomUUID(), role }));
  const riders = make(input.riders, "rider"),
    restaurants = make(input.restaurants, "restaurant"),
    customers = make(input.customers, "customer");
  await db.$transaction(async (t) => {
    await t.users.createMany({
      data: [...riders, ...restaurants, ...customers],
    });
    await t.riders.createMany({
      data: riders.map(({ id }) => ({ id, capacity: input.rider_capacity })),
    });
    await t.restaurants.createMany({
      data: restaurants.map(({ id }) => ({ id, ...input.near })),
    });
  });
  const sign = ({ id, role }: { id: string; role: Actor["role"] }) => ({
    id,
    token: token(id, role),
  });
  res.json({
    riders: riders.map((r) => ({ ...sign(r), capacity: input.rider_capacity })),
    restaurants: restaurants.map(sign),
    customers: customers.map(sign),
  });
};
