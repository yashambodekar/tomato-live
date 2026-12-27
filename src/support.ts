import { z } from "zod";
import type { RequestHandler } from "express";
import { db, env, id, log } from "./core.js";
import { snapshot } from "./tracking.js";
import type { Actor } from "./auth.js";

type View = Awaited<ReturnType<typeof snapshot>>;
async function classify(v: View) {
  const minutes = (Date.now() - v.status_at.getTime()) / 60000;
  if (["CANCELLED", "DELIVERED"].includes(v.status)) return "UNKNOWN";
  if (v.payment_status === "PENDING") return "PAYMENT_PENDING";
  if ((v.status === "PLACED" || v.status === "ACCEPTED") && minutes >= 20)
    return "RESTAURANT_DELAY";
  if (v.rider_id && !v.rider_location) return "RIDER_OFFLINE";
  if (v.status === "READY" && !v.rider_id) {
    if (
      await db.dispatch_offers.findFirst({
        where: { order_id: v.order_id, status: "EXPIRED" },
      })
    )
      return "OFFER_TIMEOUT";
    if (v.dispatch_status === "SEARCHING" && minutes >= 0.5)
      return "RIDER_UNAVAILABLE";
  }
  if (v.status === "PICKED_UP" && minutes >= 30) return "DELIVERY_DELAY";
  return "UNKNOWN";
}
const reasons = {
  PAYMENT_PENDING: "Payment has not cleared.",
  RESTAURANT_DELAY:
    "The order has been waiting at its current restaurant stage for at least 20 minutes.",
  RIDER_OFFLINE: "The assigned rider has no current location signal.",
  OFFER_TIMEOUT: "A rider offer expired without acceptance.",
  RIDER_UNAVAILABLE:
    "Dispatch is still looking for an eligible rider after 30 seconds.",
  DELIVERY_DELAY: "At least 30 minutes have passed since pickup.",
  UNKNOWN: "There is no confirmed delay reason.",
};
const tools = [
  "get_order_status",
  "get_dispatch_status",
  "get_rider_location",
  "get_order_eta",
  "classify_delay_reason",
] as const;
type Tool = (typeof tools)[number];
// The model chooses a read tool. It cannot supply an identity or render facts.
async function select(question: string): Promise<Tool> {
  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" +
      env.GEMINI_MODEL +
      ":generateContent",
    {
      method: "POST",
      signal: AbortSignal.timeout(3000),
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY!,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: question }] }],
        tools: [
          {
            functionDeclarations: tools.map((name) => ({
              name,
              description:
                name.replaceAll("_", " ") + " for the authenticated order",
            })),
          },
        ],
        toolConfig: { functionCallingConfig: { mode: "ANY" } },
      }),
    },
  );
  if (!response.ok) throw Error("Model unavailable");
  const result = await response.json();
  return z
    .enum(tools)
    .parse(result.candidates[0].content.parts[0].functionCall.name);
}
async function orderTools(actor: Actor, order_id: string) {
  const view = await snapshot(actor, order_id);
  const reason = await classify(view);
  const read = {
    get_order_status: () => view.status,
    get_dispatch_status: () => view.dispatch_status,
    get_rider_location: () => view.rider_location,
    get_order_eta: () => view.eta_minutes,
    classify_delay_reason: () => reason,
  };
  return { view, read };
}
export const ask: RequestHandler = async (req, res) => {
  const { order_id, question } = z
    .object({ order_id: id, question: z.string().trim().min(1).max(1000) })
    .parse(req.body);
  const { view, read } = await orderTools(req.actor, order_id);
  let tool: Tool = /late|delay|why/i.test(question)
    ? "classify_delay_reason"
    : /when|eta/i.test(question)
      ? "get_order_eta"
      : "get_rider_location";
  let source = "deterministic";
  if (env.GEMINI_API_KEY) {
    try {
      tool = await select(question);
      source = "gemini";
    } catch {
      log.warn("Using deterministic support");
    }
  }
  const location = read.get_rider_location();
  const statements = {
    get_order_status: "Order status is " + read.get_order_status() + ".",
    get_dispatch_status:
      "Dispatch status is " + read.get_dispatch_status() + ".",
    get_order_eta:
      view.eta_minutes === null
        ? "No current travel estimate."
        : "Estimated travel time is " + read.get_order_eta() + " minutes.",
    get_rider_location: location
      ? "Last rider position was " +
        location.lat +
        ", " +
        location.lng +
        " at " +
        location.timestamp +
        "."
      : view.rider_id
        ? "No live position available."
        : "No rider assigned.",
    classify_delay_reason: reasons[read.classify_delay_reason()],
  };
  const order = new Set<Tool>([
    tool,
    "get_order_status",
    "get_dispatch_status",
    "get_rider_location",
    "get_order_eta",
    "classify_delay_reason",
  ]);
  res.json({
    ...view,
    answer: [...order].map((t) => statements[t]).join(" "),
    delay_reason: read.classify_delay_reason(),
    source,
    tool,
  });
};
