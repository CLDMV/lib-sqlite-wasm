/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-full-child.mjs
 *	@Date: 2026-12-04T22:42:58-08:00 (1796452978)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:17-08:00 (1795642217)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Child process for the full-filesystem test. It runs inside a user and mount namespace with a small
 * tmpfs mounted at `<dir>`, fills it until a commit fails, and prints one JSON line with what it saw:
 *
 *   node fs-full-child.mjs <dir>
 *
 * The ballast file in `<dir>` is what the test frees afterwards to make room again.
 */
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { provide } from "../../src/core/platform.mts";
import { capabilities } from "../../src/node.mts";
import { open } from "./fs-helpers.mjs";

provide(capabilities);

const [dir] = process.argv.slice(2);
const path = join(dir, "full.db");
const ballast = join(dir, "ballast");
const report = {};

const insert = "INSERT INTO t (payload) VALUES (randomblob(1000))";

writeFileSync(ballast, Buffer.alloc(64 * 1024));
let db = await open(path, { journal: "delete" });
db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, payload BLOB)");

// Autocommit inserts until the tmpfs refuses one.
let committed = 0;
try {
	for (;;) {
		db.exec(insert);
		committed++;
	}
} catch (thrown) {
	report.failure = { errcode: thrown.errcode, message: thrown.message };
}
report.committed = committed;
db.close();

// A new connection recovers whatever the failed commit left (a hot journal) and finds only what was committed.
db = await open(path, { journal: "delete" });
report.integrity = db.exec("PRAGMA integrity_check")[0].integrity_check;
report.rows = db.exec("SELECT count(*) AS n FROM t")[0].n;

// Still full: the write fails the same way again.
try {
	db.exec(insert);
	report.stillFull = false;
} catch (thrown) {
	report.stillFull = thrown.errcode;
}

// Space freed: writes go through, and the data stays consistent.
rmSync(ballast);
db.exec(insert);
report.rowsAfter = db.exec("SELECT count(*) AS n FROM t")[0].n;
report.integrityAfter = db.exec("PRAGMA integrity_check")[0].integrity_check;
db.close();

console.log(JSON.stringify(report));
