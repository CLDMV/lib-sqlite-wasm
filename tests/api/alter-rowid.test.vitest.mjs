/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/alter-rowid.test.vitest.mjs
 *	@Date: 2026-12-07T08:30:00-08:00 (1796661000)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-07T08:30:00-08:00 (1796661000)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview ALTER TABLE and the hidden rowid. SQLite 3.54 refuses to add, drop or rename to or from a column named
 * like the rowid (`rowid`, `oid`, `_rowid_`) on a table that has a rowid; 3.53 and earlier accepted it. The refusal is
 * upstream's, not something this package adds, so the bundled SQLite's behaviour is pinned here, along with the way to get
 * a column named `rowid`: declare it in `CREATE TABLE`.
 */
import { describe, expect, it } from "vitest";
import { memory } from "./helpers.mjs";

describe("a column named like the rowid", () => {
	it.each(["rowid", "oid", "_rowid_"])("cannot be added with ALTER TABLE (%s)", async (name) => {
		const db = await memory();
		db.execute("create table t(a)");
		expect(() => db.execute(`alter table t add column ${name} integer`)).toThrow(new RegExp(`cannot add rowid alias: ${name}`));
		db.close();
	});

	it("cannot be dropped, or renamed to or from", async () => {
		const db = await memory();
		db.execute("create table t(rowid text, b integer)");
		expect(() => db.execute("alter table t drop column rowid")).toThrow(/cannot drop rowid alias: rowid/);
		expect(() => db.execute("alter table t rename column rowid to a")).toThrow(/cannot rename from rowid alias: rowid/);
		expect(() => db.execute("alter table t rename column b to oid")).toThrow(/cannot rename to rowid alias: oid/);
		db.close();
	});

	it("is allowed on a WITHOUT ROWID table, which has no hidden rowid", async () => {
		const db = await memory();
		db.execute("create table t(a primary key) without rowid");
		db.execute("alter table t add column rowid integer");
		expect(
			db
				.prepare("select name from pragma_table_info('t') order by cid")
				.all()
				.map((row) => row.name)
		).toEqual(["a", "rowid"]);
		db.close();
	});

	it("is allowed in CREATE TABLE, where it shadows the hidden rowid", async () => {
		const db = await memory();
		db.execute("create table t(a, rowid integer)");
		db.prepare("insert into t(a, rowid) values ('x', 41)").run();
		expect(db.prepare("select rowid from t").get()).toEqual({ rowid: 41 });
		expect(db.prepare("select _rowid_ as hidden from t").get()).toEqual({ hidden: 1 });
		db.close();
	});
});
