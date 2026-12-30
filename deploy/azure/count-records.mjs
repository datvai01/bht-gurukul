// Prints how many records the main tables hold and the time of the last recorded change. Reads only.
import { createRequire } from "node:module";
const pg = createRequire(new URL("../../lib/db/package.json", import.meta.url))("pg");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
await client.query("SET default_transaction_read_only = on");
for (const table of ["members", "students", "student_registrations", "enrollments", "payments", "membership_payments", "courses", "audit_logs"]) {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
  console.log(`  ${table.padEnd(24)}${rows[0].n}`);
}
const { rows } = await client.query("SELECT max(created_at) AS last FROM audit_logs");
console.log(`  last recorded change    ${rows[0].last?.toISOString?.() ?? "none"}`);
await client.end();
