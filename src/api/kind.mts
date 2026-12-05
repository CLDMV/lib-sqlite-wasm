/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/api/kind.mts
 *	@Date: 2026-12-04T07:48:03-08:00 (1796399283)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-04T07:48:03-08:00 (1796399283)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The kind-aware ordering helper: `kinds.rank(value)`, the callback hosts register as a scalar function
 * to order columns that hold JavaScript- or JSON-typed values.
 *
 * Nothing is registered by itself and no default code path changes: the host opts in with one
 * `db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true })` call and then writes
 * `ORDER BY kind_rank(value), value` (see the README's kind-aware ordering section).
 *
 * The ranks deliberately match SQLite's own storage-class ordering — NULL < numbers < TEXT < BLOB — so the recipe
 * agrees with native `ORDER BY` wherever SQLite already has an opinion. The one extension is where SQLite has none:
 * a JavaScript boolean ranks as its numeric value (true 1, false 0), the same conversion `json_extract` applies to a
 * JSON `true`/`false` and the same one this library's binding uses, so flags stored as JSON order with the numbers.
 *
 * Two faster routes give the same ranks. `kinds.sql(expression)` is the same ranking as plain SQL, so ordering by it
 * never leaves SQLite. And when `kinds.rank` itself is registered as a scalar function, `db.fn.scalar` answers each call
 * from the argument's storage class (`kindOfType`) without reading the value into JavaScript.
 */
import { SQLITE_BLOB, SQLITE_FLOAT, SQLITE_INTEGER, SQLITE_NULL, SQLITE_TEXT } from "../core/constants.mts";

/** The rank of a value SQLite stores as NULL. */
const NULL_RANK = 0;
/** The rank of a value SQLite stores as INTEGER or REAL — JSON booleans included, as 1 and 0. */
const NUMBER_RANK = 1;
/** The rank of a value SQLite stores as TEXT (a JSON string, object or array included). */
const TEXT_RANK = 2;
/** The rank of a value SQLite stores as BLOB. */
const BLOB_RANK = 3;

/**
 * The rank of an SQLite storage class (`sqlite3_value_type`'s result), as the bigint a result takes. This is what
 * `kinds.rank` computes for the value SQLite stored, so a registered `kinds.rank` can skip the value's round trip into
 * JavaScript.
 */
export function kindOfType(type: number): bigint {
	switch (type) {
		case SQLITE_INTEGER:
		case SQLITE_FLOAT:
			return 1n;
		case SQLITE_TEXT:
			return 2n;
		case SQLITE_BLOB:
			return 3n;
		case SQLITE_NULL:
		default:
			return 0n;
	}
}

/** The TypeError for a value that has no rank. */
function unsupported(input: unknown): TypeError {
	const kind =
		input instanceof Date
			? "a Date"
			: typeof input === "object"
				? `an object (${Object.prototype.toString.call(input)})`
				: `a ${typeof input}`;
	return new TypeError(`sqlite-wasm: cannot rank ${kind}; use null, a number, a bigint, a string, a boolean or a Uint8Array`);
}

/**
 * The kind-aware ordering helpers.
 */
export const kinds = Object.freeze({
	/**
	 * The rank of one value for kind-aware ordering: 0 for null, 1 for a number (a boolean counts as its numeric
	 * value, so it ranks with the numbers), 2 for text, 3 for a blob. Anything else is a `TypeError`, as in
	 * [values](./values.mts).
	 */
	rank(input: unknown): number {
		if (input === null || input === undefined) return NULL_RANK;
		switch (typeof input) {
			case "number":
			case "bigint":
			case "boolean":
				return NUMBER_RANK;
			case "string":
				return TEXT_RANK;
		}
		if (input instanceof Uint8Array) return BLOB_RANK;
		throw unsupported(input);
	},

	/**
	 * The rank as an SQL expression over `expression`: `kinds.sql("v")` is the same number `kind_rank(v)` gives, worked
	 * out by SQLite itself, so nothing is registered and no row crosses into JavaScript. `ORDER BY ${kinds.sql("v")}, v`
	 * is the recipe without the function. `expression` is SQL text, put in as written: pass a column or expression you
	 * wrote, never a value from outside.
	 */
	sql(expression: string): string {
		if (typeof expression !== "string" || expression.trim() === "") {
			throw new TypeError("sqlite-wasm: kinds.sql() takes a non-empty SQL expression");
		}
		return `(CASE typeof(${expression}) WHEN 'null' THEN ${NULL_RANK} WHEN 'integer' THEN ${NUMBER_RANK} WHEN 'real' THEN ${NUMBER_RANK} WHEN 'text' THEN ${TEXT_RANK} ELSE ${BLOB_RANK} END)`;
	}
});
