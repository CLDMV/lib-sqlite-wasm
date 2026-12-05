/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-enospc.test.vitest.mjs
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
 * @fileoverview A really full filesystem, not mocked writes (tests/vfs/fs-full.test.vitest.mjs covers the mapping with
 * mocks): a child process mounts a small tmpfs, fills it through the fs driver and reports what it saw. Mounting needs
 * a user and mount namespace, so the test runs where `unshare -Urm` works and skips where it doesn't. See "Running
 * the full-filesystem test" in the README.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CHILD = fileURLToPath(new URL("./fs-full-child.mjs", import.meta.url));
const FULL = 13;
const SIZE = "512k";

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Runs `script` (with the folder as `$0`) in a new user and mount namespace; undefined when namespaces aren't available. */
function namespaced(directory, script, ...args) {
	const result = spawnSync("unshare", ["-Urm", "sh", "-c", script, directory, ...args], { encoding: "utf8", timeout: 120000 });
	return result.error === undefined ? result : undefined;
}

const folder = () => {
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-full-"));
	made.push(directory);
	return directory;
};

/** Whether this environment lets the test mount a tmpfs of its own. */
function canMount() {
	const probe = folder();
	const result = namespaced(probe, `mount -t tmpfs -o size=64k tmpfs "$0"`);
	return result !== undefined && result.status === 0;
}

describe.skipIf(process.platform !== "linux" || !canMount())("a really full filesystem (needs a user namespace)", () => {
	it("fails the commit with SQLITE_FULL, stays consistent, and writes again once space is freed", () => {
		const directory = folder();
		const result = namespaced(
			directory,
			`mount -t tmpfs -o size=${SIZE} tmpfs "$0" && exec "$1" --no-warnings "$2" "$0"`,
			process.execPath,
			CHILD
		);
		// No error output at all: the child runs with --no-warnings, so Node's own warnings (and the "Use `node
		// --trace-warnings ...`" line that follows each) can't show up.
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		const report = JSON.parse(result.stdout.trim().split("\n").at(-1));

		// A commit the filesystem refused is SQLITE_FULL, not a generic I/O error.
		expect(report.failure).toMatchObject({ errcode: FULL, message: "database or disk is full" });
		expect(report.committed).toBeGreaterThan(0);
		// What was committed is all that's there, and the file is sound.
		expect(report.integrity).toBe("ok");
		expect(report.rows).toBe(report.committed);
		expect(report.stillFull).toBe(FULL);
		// With the ballast gone the same write succeeds.
		expect(report.rowsAfter).toBe(report.committed + 1);
		expect(report.integrityAfter).toBe("ok");
	});
});
