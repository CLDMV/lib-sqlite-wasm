/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/typecheck/drizzle-proxy.check.mts
 *	@Date: 2026-12-06T04:19:24+00:00 (1796530764)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-08T23:51:31-08:00 (1796802691)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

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
