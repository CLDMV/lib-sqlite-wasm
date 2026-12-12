/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/lock-contention.test.vitest.mjs
 *	@Date: 2026-12-09T18:46:20-08:00 (1796870780)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-11T18:56:17-08:00 (1797044177)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Waiting for a lock a hard link's other name holds is asynchronous (the event loop keeps running) and the
 * refusal names the holder and its lock folder.
 */
import { spawn } from "node:child_process";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { rejected, sqlite } from "./helpers.mjs";

const CHILD = fileURLToPath(new URL("./lock-child.mjs", import.meta.url));

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("a hard link to a database another process holds", () => {
	it("waits without blocking the event loop and fails with the holder named", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sqlite-wasm-contention-"));
		made.push(dir);
		const a = join(dir, "a.sqlite");
		const b = join(dir, "b.sqlite");
		writeFileSync(a, "");
		const proc = spawn(process.execPath, [CHILD, a, "temp"], { stdio: ["pipe", "pipe", "inherit"] });
		try {
			await new Promise((resolve, reject) => {
				proc.stdout.setEncoding("utf8");
				proc.stdout.on("data", (chunk) => chunk.includes("open") && resolve());
				proc.on("exit", () => reject(new Error("the child exited before opening")));
			});
			linkSync(a, b);
			const stamps = [];
			const timer = setInterval(() => stamps.push(performance.now()), 50);
			const started = performance.now();
			const thrown = await rejected(sqlite.open(b, { lock: "temp", journal: "delete", timeout: 600 }));
			const ended = performance.now();
			clearInterval(timer);
			expect(ended - started).toBeGreaterThanOrEqual(500);
			// A synchronous wait would hold the thread for the whole 600 ms timeout: no gap between ticks may come near that.
			const times = [started, ...stamps, ended];
			const longest = Math.max(...times.slice(1).map((t, i) => t - times[i]));
			expect(longest).toBeLessThan(300);
			expect(stamps.length).toBeGreaterThanOrEqual(2);
			expect(thrown.number).toBe(5);
			expect(thrown.owner?.pid).toBe(proc.pid);
			expect(typeof thrown.folder).toBe("string");
		} finally {
			proc.stdin.write("close\n");
			await new Promise((resolve) => proc.on("exit", resolve));
		}
	});
});
