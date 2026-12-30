// Creates (or updates) the database user the website signs in with. It can read and write rows but
// cannot create, change or drop tables. Run by 03-database.sh as the database administrator.
import { createRequire } from "node:module";
const pg = createRequire(new URL("../../lib/db/package.json", import.meta.url))("pg");
const { DATABASE_URL, DB_USER, DB_PASSWORD } = process.env;
if (!DATABASE_URL || !DB_USER || !DB_PASSWORD) throw new Error("DATABASE_URL, DB_USER and DB_PASSWORD are required.");

const client = new pg.Client({ connectionString: DATABASE_URL });
await client.connect();
const user = client.escapeIdentifier(DB_USER), password = client.escapeLiteral(DB_PASSWORD);
const { rows: [{ database }] } = await client.query("SELECT current_database() AS database");
const found = (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [DB_USER])).rowCount;
for (const statement of [
  `${found ? "ALTER" : "CREATE"} ROLE ${user} LOGIN PASSWORD ${password}`,
  "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
  `GRANT CONNECT ON DATABASE ${client.escapeIdentifier(database)} TO ${user}`,
  `GRANT USAGE ON SCHEMA public TO ${user}`,
  `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${user}`,
  `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${user}`,
  // Tables added by a later release are covered too.
  `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${user}`,
  `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${user}`,
]) await client.query(statement);
await client.end();
console.log(`Database user ${DB_USER} is ready.`);
