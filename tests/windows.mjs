/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/windows.mjs
 *	@Date: 2026-12-23T20:42:02-08:00 (1798087322)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T20:42:02-08:00 (1798087322)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview What CI runs on Windows (`npm run test:windows`): the one place that selects it. For now the owner-lock
 * files; an empty FILES list would run the whole Node suite.
 *
 * Left out as whole files: tests/api/lock.test, tests/api/lock-eacces.test and tests/vfs/fs-private.test (they need user
 * ids and permission bits), tests/vfs/fs-mode.test (skips itself on Windows), tests/vfs/fs-proc.test (`/proc`).
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FILES = [
	"tests/vfs/lock-guard",
	"tests/vfs/fs-lock",
	"tests/vfs/fs-race",
	"tests/vfs/fs-reclaim",
	"tests/vfs/fs-stale",
	"tests/api/lock-contention",
	"tests/api/lock-record-id",
	"tests/api/lock-rename",
	"tests/api/busy-owner"
];

/** Rows that can't mean anything on Windows, by name, with why. Rows that skip themselves aren't listed. */
const SKIPPED = {
	// Windows refuses to rename a folder that holds an open database.
	"lets a second open of the new path share the lock": "renames the folder of an open database",
	"shares the lock with a synchronous open of the new path": "renames the folder of an open database",
	"keeps the SQLite lock levels shared across the rename": "renames the folder of an open database",
	"closes quietly when the lock folder was removed": "renames the folder of an open database",
	"leaves the moved folder behind where no descriptor": "renames the folder of an open database",
	"don't stand in for each other": "renames the folder of an open database",
	// tests/api/busy-owner starts lock-child.mjs by a URL's pathname, which isn't a file path on Windows.
	'names the lock folder of a "temp" lock, which is not beside': "starts its child by a URL pathname",
	"names the lock folder of a lock kept in a folder of your own": "starts its child by a URL pathname",
	"gives the holder's pid and host as fields": "starts its child by a URL pathname",
	// Windows can't open a directory to flush it, so there is no directory sync to count.
	"knows from the open itself whether it created the file": "counts directory syncs",
	"creates the file again when it is deleted between": "counts directory syncs"
};

const names = Object.keys(SKIPPED);
for (const name of names) console.log(`skipped on Windows: "${name}" (${SKIPPED[name]})`);
const runner = fileURLToPath(new URL("./run-vitest.mjs", import.meta.url));
const done = spawnSync(process.execPath, [runner, `--testNamePattern=^(?!.*(?:${names.join("|")}))`, "--", ...FILES], {
	stdio: "inherit"
});
process.exit(done.status ?? 1);
