import {
  drizzle,
  type PostgresJsDatabase,
} from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { getPostgresUrl } from "./url";

// Load environment variables
import { config } from "dotenv";
config();

export type Database = PostgresJsDatabase<typeof schema>;

let db: Database | null = null;
const postgresUrl = getPostgresUrl();

// Only initialize database if POSTGRES_URL is available
if (postgresUrl) {
  console.log("🗄️  Using PostgreSQL database");
  // POSTGRES_URL uses Supabase's transaction pooler (port 6543), where a
  // request may run on a different physical connection each time. Prepared
  // statements are connection-local, so they must be disabled for this mode.
  const client = postgres(postgresUrl, { prepare: false });
  db = drizzle(client, { schema });
}

export default db;
