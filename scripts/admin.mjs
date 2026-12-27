import { token } from "../dist/src/auth.js";
import { db, close } from "../dist/src/core.js";

// Local operations only. Never expose token issuance as an HTTP endpoint.
try {
  const admin = await db.users.create({ data: { role: "admin" } });
  console.log(token(admin.id, "admin"));
} finally {
  await close();
}
