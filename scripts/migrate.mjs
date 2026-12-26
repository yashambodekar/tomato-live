import "dotenv/config";
import pg from "pg";
import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
});
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(730905)");
  await client.query(
    "CREATE TABLE IF NOT EXISTS tomato_migrations(name text primary key, checksum text not null, applied_at timestamptz default now())",
  );
  for (const entry of (
    await readdir("prisma/migrations", { withFileTypes: true })
  ).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const sql = await readFile(
      `prisma/migrations/${entry.name}/migration.sql`,
      "utf8",
    );
    const hash = createHash("sha256").update(sql).digest("hex");
    const { rows } = await client.query(
      "SELECT checksum FROM tomato_migrations WHERE name=$1",
      [entry.name],
    );
    if (rows.length) {
      if (rows[0].checksum !== hash)
        throw new Error("Migration changed: " + entry.name);
      continue;
    }
    await client.query(sql);
    await client.query(
      "INSERT INTO tomato_migrations(name,checksum) VALUES ($1,$2)",
      [entry.name, hash],
    );
    console.log("Applied", entry.name);
  }
  await client.query("COMMIT");
} catch (err) {
  await client.query("ROLLBACK");
  throw err;
} finally {
  await client.end();
}
