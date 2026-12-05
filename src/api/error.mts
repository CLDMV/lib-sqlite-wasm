/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/api/error.mts
 *	@Date: 2026-11-25T01:43:39-08:00 (1795599819)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:11-08:00 (1795642211)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `sqlite.error`: the error thrown for anything SQLite reports as a failure.
 */
import { codeName } from "../core/codes.mts";

/** The process that holds a lock: the record in `owner.json`, or the row the "db" lock keeps in the database. */
export interface owner {
	pid: number;
	hostname: string;
	/** When the lock was taken, as an ISO 8601 timestamp. */
	started: string;
}

/** What a lock failure can say about the lock: who holds it and where it lives. */
export interface lockDetails {
	owner?: owner;
	folder?: string;
}

/** An SQLite failure: `code` is the result code's name, `number` the extended result code, `sql` the statement. */
export class error extends Error {
	/** The extended result code's name, e.g. "SQLITE_CONSTRAINT_UNIQUE". */
	readonly code: string;
	/** The extended result code, e.g. 2067. */
	readonly number: number;
	/** The SQL that failed, when the failure came from a statement. */
	readonly sql: string | undefined;
	/** For a `SQLITE_BUSY` from the owner lock ("beside", "temp", a folder, "db"): the process that holds it. */
	readonly owner: owner | undefined;
	/** For a `SQLITE_BUSY` from a folder lock: the lock folder. */
	readonly folder: string | undefined;

	constructor(message: string, number: number, sql?: string, options?: ErrorOptions & lockDetails) {
		super(message, options);
		this.owner = options?.owner;
		this.folder = options?.folder;
		this.name = "sqlite.error";
		this.code = codeName(number);
		this.number = number;
		this.sql = sql;
	}
}
