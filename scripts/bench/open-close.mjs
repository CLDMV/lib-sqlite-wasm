/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: scripts/bench/open-close.mjs
 *	@Date: 2026-12-03T00:00:00-08:00 (1796284800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-03T00:00:00-08:00 (1796284800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * Phase decomposition of one open+close cycle: how much of the cycle each part costs, on the shared runtime.
 *   full       — sqlite.open() + db.close()
 *   claim      — the driver load, the owner lock and the route registration, then released
 *   engine     — sqlite3_open_v2 + sqlite3_close_v2 alone
 *   pragmas    — the open-time configuration statements, re-run on an open connection
 *   close      — db.close() on a connection opened outside the timing
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claim, connect, settings } from "../../dist/api/open.mjs";
import { database } from "../../dist/api/database.mjs";
import { runtime } from "../../dist/api/runtime.mjs";
import { execute, query } from "../../dist/api/connection.mjs";
import sqlite from "../../dist/index.mjs";

const cycles = Number(process.argv[2] ?? 50);
const directory = mkdtempSync(join(tmpdir(), "open-close-probe-"));

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

/** Times `body`, awaiting it when it is async. */
async function time(body) {
	const started = performance.now();
	await body();
	return performance.now() - started;
}

const shared = await runtime();
const { exports, memory } = shared.instance;
const phases = { full: [], open: [], claim: [], engineOpen: [], engineClose: [], pragmas: [], close: [] };

try {
	for (let cycle = 0; cycle < cycles; cycle++) {
		const path = join(directory, `probe-${cycle % 4}.db`);
		{
			const started = performance.now();
			const db = await sqlite.open(path, { journal: "wal", sync: "normal", lock: "beside" });
			const opened = performance.now() - started;
			phases.open.push(opened);
			phases.full.push(opened + (await time(async () => db.close())));
		}

		{
			const resolved = settings(path, { journal: "wal", sync: "normal", lock: "beside" });
			const held = await claim(shared, resolved.storage, { path, readonly: false, create: true, timeout: 5000, lock: resolved.lock });
			phases.claim.push(await time(() => held.release()));
		}

		{
			// A fresh, empty database file every cycle: the raw engine floor without any journal-mode history.
			const fresh = join(directory, `engine-${cycle}.db`);
			writeFileSync(fresh, "");
			const name = memory.allocCString(fresh);
			const out = memory.alloc(4);
			const dbHandle = memory.alloc(4);
			phases.engineOpen.push(
				await time(() => {
					const rc = exports.sqlite3_open_v2(name.pointer, dbHandle, 2 | 4 | 0x02000000, 0);
					if (rc !== 0) throw new Error(`open failed: ${rc}`);
				})
			);
			const raw = memory.view().getUint32(dbHandle, true);
			phases.engineClose.push(await time(() => exports.sqlite3_close_v2(raw)));
			memory.free(dbHandle);
			memory.free(name.pointer);
			memory.free(out);
			rmSync(fresh, { force: true });
		}

		{
			const connection = await connect(path, settings(path, { journal: "wal", sync: "normal", lock: "beside" }));
			phases.pragmas.push(
				await time(() => {
					execute(connection, "PRAGMA locking_mode = EXCLUSIVE");
					query(connection, "PRAGMA journal_mode = wal");
					execute(connection, "PRAGMA locking_mode = NORMAL");
					execute(connection, "PRAGMA synchronous = normal; PRAGMA foreign_keys = ON");
				})
			);
			const held = new database(connection);
			phases.close.push(await time(() => held.close()));
		}
	}

	const report = Object.fromEntries(Object.entries(phases).map(([name, values]) => [name, { median: median(values), samples: values }]));
	console.log(JSON.stringify(report, null, 1));
} finally {
	rmSync(directory, { recursive: true, force: true });
}
