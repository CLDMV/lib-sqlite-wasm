/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/typecheck/proxy-sync.check.mts
 *	@Date: 2026-12-14T00:00:00-08:00 (1797235200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-14T00:00:00-08:00 (1797235200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Type-level check, run by `npm run types:check`: `db.proxy.sync()` returns `{ rows }` and not a
 * promise, a worker client's `proxy` has no `sync`, and `drizzle(db.proxy)` still type-checks.
 */
import { drizzle } from "drizzle-orm/sqlite-proxy";
import type sqliteType from "../../src/index.mts";
import type { database as client } from "../../src/worker/client.mts";

declare const db: Awaited<ReturnType<typeof sqliteType.open>>;
declare const remote: client;

type equal<a, b> = (<t>() => t extends a ? 1 : 2) extends <t>() => t extends b ? 1 : 2 ? true : false;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const same: equal<ReturnType<typeof db.proxy.sync>, { rows: any[] }> = true;

export const result = db.proxy.sync("select 1", [], "all");
export const rows: unknown[] = result.rows;
// @ts-expect-error a synchronous result is not a promise
export const notPromise: Promise<unknown> = result;
// @ts-expect-error a worker client's proxy has no sync
export const noSync = remote.proxy.sync;
export const asyncStill: Promise<{ rows: unknown[] }> = db.proxy("select 1", [], "all");
export const wrapped = drizzle(db.proxy);
export { same };
