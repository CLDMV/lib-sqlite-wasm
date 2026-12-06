/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/api/proxy.mts
 *	@Date: 2026-12-05T00:00:00-08:00 (1796457600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-05T00:00:00-08:00 (1796457600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The result shaping behind `db.proxy()`, shared by the synchronous database and the worker client so the
 * two return the same thing: Drizzle's `sqlite-proxy` callback.
 */

/** The `method` Drizzle's `sqlite-proxy` passes. */
export type method = "run" | "all" | "values" | "get";

/** The drizzle `sqlite-proxy` callback. */
export type proxy = (sql: string, params: unknown[], method: method) => Promise<{ rows: unknown }>;

/** How a statement runs for `method`: `run` executes it, anything else reads positional rows (`first` for just one). */
export function plan(method: method): { shape: "run" | "raw"; first: boolean } {
	return { shape: method === "run" ? "run" : "raw", first: method === "get" };
}

/** What `proxy` resolves with for `method`, given what the statement returned. */
export function rowsOf(method: method, result: unknown): { rows: unknown } {
	if (method === "run") return { rows: [] };
	if (method === "get") return { rows: result ?? null };
	return { rows: result };
}

/** Set on every worker client (and on no synchronous database), so Drizzle's wrapper can tell the two apart now that both have `proxy`. */
export const REMOTE: unique symbol = Symbol.for("@cldmv/sqlite-wasm/remote");
