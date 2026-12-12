/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/index.mts
 *	@Date: 2026-11-25T00:47:55-08:00 (1795596475)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-04T07:49:40-08:00 (1796399380)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Package entry: `sqlite.open()`, `sqlite.error` and the kind-aware ordering helper `sqlite.kinds.rank`.
 *
 * ```js
 * import sqlite from "@cldmv/sqlite-wasm";
 * const db = await sqlite.open("app.sqlite3", { storage: "memory" });
 * db.prepare("select ? as answer").get(42); // { answer: 42 }
 * ```
 *
 * Nothing runs at import time: the wasm module is compiled and instantiated by the first `open()`, so this entry can
 * also be loaded through the CommonJS wrapper (require(esm) cannot wait for top-level await).
 */
import { error } from "./api/error.mts";
import { kinds } from "./api/kind.mts";
import { open, openSync, ready } from "./api/open.mts";
import { provide } from "./core/platform.mts";
import { provideRandom } from "./core/random.mts";
import { capabilities, randomFill } from "./node.mts";

// The main entry runs in Node: the shared code reads the wasm from disk, opens files and checks processes through these.
provide(capabilities);
provideRandom(randomFill);

/** The package's API. */
export interface sqlite {
	/** Opens a database. */
	readonly open: typeof open;
	/** Loads the wasm runtime, the file storage driver and the process helper, so `openSync()` can run (Node only). */
	readonly ready: typeof ready;
	/** Opens a database synchronously in Node, after `await sqlite.ready()`; locks are never waited for. */
	readonly openSync: typeof openSync;
	/** The class of every error SQLite reports. */
	readonly error: typeof error;
	/** Alias of `error`. */
	readonly err: typeof error;
	/** The kind-aware ordering helpers (opt-in: register `kinds.rank` as a scalar function to use it in SQL). */
	readonly kinds: typeof kinds;
}

const sqlite: sqlite = Object.freeze({ open, openSync, ready, error, err: error, kinds });

export default sqlite;
export { open, openSync, ready, error, error as err, kinds };
export type { database, pragma, info, checkpoint, mode } from "./api/database.mts";
export type { statement, row, result, column } from "./api/statement.mts";
export type { options, storage, journal, sync } from "./api/open.mts";
export type { fn, aggregate } from "./api/functions.mts";
export type { transaction } from "./api/transaction.mts";
export type { value } from "./api/values.mts";
