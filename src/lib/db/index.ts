import { config } from "dotenv";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

config();

const metaEnv = import.meta as { env?: { DATABASE_URL?: string } };
const databaseUrl = process.env.DATABASE_URL || metaEnv.env?.DATABASE_URL;

let dbInstance: PostgresJsDatabase<typeof schema> | undefined;
if (databaseUrl) {
	const client = postgres(databaseUrl, {
		max: 5,
		// Recycle idle sockets before the remote server (or a NAT/firewall in
		// between) drops them, which otherwise surfaces as ECONNRESET on the
		// first query that reuses a dead connection.
		idle_timeout: 30,
		max_lifetime: 60 * 30,
		connect_timeout: 10,
		keep_alive: 30,
	});
	dbInstance = drizzle(client, { schema });
}

export const db = dbInstance as PostgresJsDatabase<typeof schema>;

export function assertDb(): void {
	if (!dbInstance) {
		throw new Error("Database not configured");
	}
}
