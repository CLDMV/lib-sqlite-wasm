/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/api/values.mts
 *	@Date: 2026-11-25T01:43:39-08:00 (1795599819)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:12-08:00 (1795642212)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Converting values between JS and SQLite: statement parameters, result columns, user function
 * arguments and results.
 *
 * JS -> SQLite: null and undefined bind NULL; a safe integer binds INTEGER and any other number REAL; a bigint binds
 * INTEGER and must fit in 64 bits; a string binds TEXT (UTF-8, embedded NUL kept); a Uint8Array binds a BLOB;
 * true / false bind 1 / 0. Anything else (Date, plain objects in a value position, symbols, functions) is a TypeError.
 *
 * SQLite -> JS: INTEGER is a number when it fits in the safe range and a bigint otherwise (always a bigint in bigint
 * mode); REAL is a number; TEXT a string; BLOB a fresh Uint8Array; NULL null.
 */
import { SQLITE_BLOB, SQLITE_FLOAT, SQLITE_INTEGER, SQLITE_NULL, SQLITE_OK } from "../core/constants.mts";
import type { SqliteInstance } from "../core/loader.mts";

/** A value SQLite stores. */
export type value = null | number | bigint | string | Uint8Array;

/** SQLITE_TRANSIENT: SQLite copies the bytes before the call returns. */
const TRANSIENT = -1;

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_INT64 = -(2n ** 63n);
const MAX_INT64 = 2n ** 63n - 1n;

/** Converts an INTEGER read from SQLite. */
export function integer(raw: bigint, bigint: boolean): number | bigint {
	return bigint || raw < MIN_SAFE || raw > MAX_SAFE ? raw : Number(raw);
}

/** Checks that `raw` fits in a signed 64-bit integer. */
function int64(raw: bigint): bigint {
	if (raw < MIN_INT64 || raw > MAX_INT64) throw new RangeError(`sqlite-wasm: ${raw} does not fit in a 64-bit integer`);
	return raw;
}

/** The TypeError for a value SQLite can't store. */
function unsupported(input: unknown): TypeError {
	const kind =
		input instanceof Date
			? "a Date"
			: typeof input === "object"
				? `an object (${Object.prototype.toString.call(input)})`
				: `a ${typeof input}`;
	return new TypeError(`sqlite-wasm: cannot store ${kind}; use null, a number, a bigint, a string, a boolean or a Uint8Array`);
}

/** The setters for one destination (a statement parameter or a function result). */
interface Sink {
	null(): number;
	int64(raw: bigint): number;
	double(raw: number): number;
	text(pointer: number, bytes: number): number;
	blob(pointer: number, bytes: number): number;
	empty(): number;
}

/** Stores `input` through `sink`, copying strings and blobs through a temporary allocation. */
function store(instance: SqliteInstance, sink: Sink, input: unknown): number {
	const { memory } = instance;
	if (input === null || input === undefined) return sink.null();
	switch (typeof input) {
		case "number":
			return Number.isSafeInteger(input) ? sink.int64(BigInt(input)) : sink.double(input);
		case "bigint":
			return sink.int64(int64(input));
		case "boolean":
			return sink.int64(input ? 1n : 0n);
		case "string": {
			const text = memory.allocCString(input);
			try {
				return sink.text(text.pointer, text.length);
			} finally {
				memory.free(text.pointer);
			}
		}
	}
	if (!(input instanceof Uint8Array)) throw unsupported(input);
	// sqlite3_bind_blob / sqlite3_result_blob treat a NULL pointer as SQL NULL, so an empty blob takes the zeroblob path.
	if (input.length === 0) return sink.empty();
	const pointer = memory.alloc(input.length);
	try {
		memory.bytes().set(input, pointer);
		return sink.blob(pointer, input.length);
	} finally {
		memory.free(pointer);
	}
}

/** Binds `input` to parameter `index` (1-based) of `stmt`; returns SQLite's result code. */
export function bindValue(instance: SqliteInstance, stmt: number, index: number, input: unknown): number {
	const { exports, memory } = instance;
	if (input === null || input === undefined) return exports.sqlite3_bind_null(stmt, index);
	switch (typeof input) {
		case "number":
			return Number.isSafeInteger(input)
				? exports.sqlite3_bind_int64(stmt, index, BigInt(input))
				: exports.sqlite3_bind_double(stmt, index, input);
		case "bigint":
			return exports.sqlite3_bind_int64(stmt, index, int64(input));
		case "boolean":
			return exports.sqlite3_bind_int64(stmt, index, input ? 1n : 0n);
		case "string": {
			const text = memory.allocCString(input);
			try {
				return exports.sqlite3_bind_text(stmt, index, text.pointer, text.length, TRANSIENT);
			} finally {
				memory.free(text.pointer);
			}
		}
	}
	if (!(input instanceof Uint8Array)) throw unsupported(input);
	// sqlite3_bind_blob / sqlite3_result_blob treat a NULL pointer as SQL NULL, so an empty blob takes the zeroblob path.
	if (input.length === 0) return exports.sqlite3_bind_zeroblob(stmt, index, 0);
	const pointer = memory.alloc(input.length);
	try {
		memory.bytes().set(input, pointer);
		return exports.sqlite3_bind_blob(stmt, index, pointer, input.length, TRANSIENT);
	} finally {
		memory.free(pointer);
	}
}

/** Sets `input` as the result of the user function call `context`. */
export function setResult(instance: SqliteInstance, context: number, input: unknown): void {
	const { exports } = instance;
	/** Runs a void sqlite3_result_* call and reports success, so it fits the Sink shape. */
	const ok = (call: () => void) => (): number => {
		call();
		return SQLITE_OK;
	};
	store(
		instance,
		{
			null: ok(() => exports.sqlite3_result_null(context)),
			int64: (raw) => ok(() => exports.sqlite3_result_int64(context, raw))(),
			double: (raw) => ok(() => exports.sqlite3_result_double(context, raw))(),
			text: (pointer, bytes) => ok(() => exports.sqlite3_result_text(context, pointer, bytes, TRANSIENT))(),
			blob: (pointer, bytes) => ok(() => exports.sqlite3_result_blob(context, pointer, bytes, TRANSIENT))(),
			empty: ok(() => exports.sqlite3_result_zeroblob(context, 0))
		},
		input
	);
}

/** Whether `input` is a bag of named parameters (a plain object). */
function isNamed(input: unknown): input is Record<string, unknown> {
	if (typeof input !== "object" || input === null) return false;
	const prototype = Object.getPrototypeOf(input);
	return prototype === Object.prototype || prototype === null;
}

/** How `stmt` takes its parameters, in order: null for an anonymous parameter, else the named key. */
export interface bindPlan {
	readonly kinds: (string | null)[];
}

/**
 * Builds the bind plan of `stmt` once: reading every parameter's name from wasm costs more than the bind itself,
 * and a prepared statement's plan never changes, so its caller keeps the plan and passes it to every bind.
 */
export function bindPlanOf(instance: SqliteInstance, stmt: number): bindPlan {
	const { exports, memory } = instance;
	const kinds: (string | null)[] = [];
	const count = exports.sqlite3_bind_parameter_count(stmt);
	for (let index = 1; index <= count; index++) {
		const name = memory.readCString(exports.sqlite3_bind_parameter_name(stmt, index));
		kinds.push(name === null || name.startsWith("?") ? null : (name.slice(1) as string));
	}
	return { kinds };
}

/**
 * Binds `parameters` to every parameter of `stmt`. Arguments are positional values, arrays of positional values, or
 * one plain object of named values (keys without the `:`, `@` or `$` prefix). Anonymous parameters (`?`, `?NNN`) take
 * the positional values in order. Every parameter must get a value and every positional value must be used.
 * Returns SQLite's result code from the first bind that failed, or SQLITE_OK.
 */
export function bindAll(instance: SqliteInstance, stmt: number, parameters: readonly unknown[], plan?: bindPlan): number {
	const positional: unknown[] = [];
	let named: Record<string, unknown> | undefined;
	for (const parameter of parameters) {
		if (Array.isArray(parameter)) positional.push(...parameter);
		else if (isNamed(parameter)) {
			if (named) throw new TypeError("sqlite-wasm: pass named parameters in a single object");
			named = parameter;
		} else positional.push(parameter);
	}
	const kinds = plan === undefined ? bindPlanOf(instance, stmt).kinds : plan.kinds;
	let next = 0;
	let index = 1;
	for (const key of kinds) {
		let input: unknown;
		if (key === null) {
			if (next >= positional.length)
				throw new RangeError(`sqlite-wasm: too few parameter values (the statement has ${kinds.length} parameters)`);
			input = positional[next++];
		} else {
			if (!named || !Object.hasOwn(named, key)) throw new RangeError(`sqlite-wasm: missing named parameter "${key}"`);
			input = named[key];
		}
		const rc = bindValue(instance, stmt, index, input);
		if (rc !== SQLITE_OK) return rc;
		index++;
	}
	if (next < positional.length) throw new RangeError(`sqlite-wasm: too many parameter values (the statement takes ${kinds.length})`);
	return SQLITE_OK;
}

/** Reads one value through the `sqlite3_column_*` family for the current row of `stmt`. */
function readColumn(instance: SqliteInstance, exports: SqliteInstance["exports"], stmt: number, index: number, bigint: boolean): value {
	switch (exports.sqlite3_column_type(stmt, index)) {
		case SQLITE_INTEGER:
			return integer(exports.sqlite3_column_int64(stmt, index), bigint);
		case SQLITE_FLOAT:
			return exports.sqlite3_column_double(stmt, index);
		case SQLITE_NULL:
			return null;
		case SQLITE_BLOB: {
			// The pointer first, then the length (sqlite.org/c3ref/column_blob.html); an empty blob has a NULL pointer.
			const at = exports.sqlite3_column_blob(stmt, index);
			return instance.memory.bytes().slice(at, at + exports.sqlite3_column_bytes(stmt, index));
		}
		default: {
			const at = exports.sqlite3_column_text(stmt, index);
			return instance.memory.readUtf8(at, exports.sqlite3_column_bytes(stmt, index));
		}
	}
}

/** Column `index` of the current row of `stmt`. */
export function columnValue(instance: SqliteInstance, stmt: number, index: number, bigint: boolean): value {
	return readColumn(instance, instance.exports, stmt, index, bigint);
}

/** The `argc` arguments at `argv` of a user function call. */
export function argumentValues(instance: SqliteInstance, argc: number, argv: number, bigint: boolean): value[] {
	const { exports, memory } = instance;
	const values: value[] = [];
	for (let i = 0; i < argc; i++) {
		const handle = memory.view().getUint32(argv + i * 4, true);
		switch (exports.sqlite3_value_type(handle)) {
			case SQLITE_INTEGER:
				values.push(integer(exports.sqlite3_value_int64(handle), bigint));
				break;
			case SQLITE_FLOAT:
				values.push(exports.sqlite3_value_double(handle));
				break;
			case SQLITE_NULL:
				values.push(null);
				break;
			case SQLITE_BLOB: {
				const at = exports.sqlite3_value_blob(handle);
				values.push(instance.memory.bytes().slice(at, at + exports.sqlite3_value_bytes(handle)));
				break;
			}
			default: {
				const at = exports.sqlite3_value_text(handle);
				values.push(instance.memory.readUtf8(at, exports.sqlite3_value_bytes(handle)));
			}
		}
	}
	return values;
}
