import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const secret = () => randomBytes(32).toString("hex");
const payment = process.env.PAYMENT_WEBHOOK_SECRET || secret();
const data = readFileSync(".env.example", "utf8")
  .replaceAll("replace-me", secret())
  .replace("JWT_SECRET=", "JWT_SECRET=" + secret())
  .replace("PAYMENT_WEBHOOK_SECRET=", "PAYMENT_WEBHOOK_SECRET=" + payment)
  .replace(
    "ENABLE_EVAL=false",
    "ENABLE_EVAL=" + String(process.argv.includes("--eval")),
  );
writeFileSync(".env", data, { flag: "wx", mode: 0o600 });
