/**
 * @fileoverview Type-level check, run by `npm run types:check`: `db.proxy` of a database and of a client must satisfy
 * the callback type `drizzle-orm/sqlite-proxy` declares, directly and through a wrapper arrow.
 */
import { drizzle } from "drizzle-orm/sqlite-proxy";
import type sqliteType from "../../src/index.mts";
import type { database as client } from "../../src/worker/client.mts";

declare const db: Awaited<ReturnType<typeof sqliteType.open>>;
declare const remote: client;

export const direct = drizzle(db.proxy);
export const viaClient = drizzle(remote.proxy);
export const wrapped = drizzle((sql, params, method) => db.proxy(sql, params, method));
