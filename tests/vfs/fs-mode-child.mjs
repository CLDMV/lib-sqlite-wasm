/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-mode-child.mjs
 *	@Date: 2026-12-23T06:18:16-08:00 (1798035496)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T06:18:16-08:00 (1798035496)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Child process for the file-mode tests: runs as another user when asked, with a chosen umask, and opens or
 * holds a database.
 *
 *   node fs-mode-child.mjs make <db> <umask> <mode>    make the database with permission bits `mode` (octal)
 *   node fs-mode-child.mjs hold <db> <umask>           open the database, print "open", close on a "close" line on stdin
 *   node fs-mode-child.mjs read <db> <umask> [wait]    open the database (waiting at most `wait` ms for its lock) and print its
 *                                           row count, or print {"error": message} and exit 1
 *
 * With LSW_DROP=<uid>:<gid> in the environment (a child started as root) the child drops to that user and group first.
 */
import { chmodSync } from "node:fs";
import { createInterface } from "node:readline";

const [command, target, mask, extra] = process.argv.slice(2);
if (process.env.LSW_DROP) {
	const [uid, gid] = process.env.LSW_DROP.split(":");
	process.setgroups([]);
	process.setgid(Number(gid));
	process.setuid(Number(uid));
}
const { default: sqlite } = await import("../../src/index.mts");
process.umask(parseInt(mask, 8));

if (command === "make") {
	const db = await sqlite.open(target, { journal: "delete" });
	db.execute("CREATE TABLE t (x); INSERT INTO t VALUES ('made')");
	db.close();
	chmodSync(target, parseInt(extra, 8));
} else if (command === "hold") {
	const db = await sqlite.open(target, { journal: "delete" });
	console.log("open");
	createInterface({ input: process.stdin }).on("line", (line) => {
		if (line !== "close") return;
		db.close();
		process.exit(0);
	});
} else {
	try {
		const db = await sqlite.open(target, { journal: "delete", ...(extra ? { wait: Number(extra) } : {}) });
		console.log(JSON.stringify(db.prepare("select count(*) from t").pluck.get()));
		db.close();
	} catch (thrown) {
		console.log(JSON.stringify({ error: String(thrown.message) }));
		process.exit(1);
	}
}
