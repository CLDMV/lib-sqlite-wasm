/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/lock-guard.test.vitest.mjs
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
 * @fileoverview A lock that is there is read before anything else is decided (#108): in use or unreadable is busy, a
 * leftover is cleared, also where a rename onto it answers "access denied" (Windows, faked here), and only where there is
 * no lock to respect does a folder that can't be written lead to the temporary lock.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "../../src/vfs/fs.mts";
import { cleanup, plantLock, scratch } from "./fs-helpers.mjs";

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal();
	return { ...real, renameSync: vi.fn(real.renameSync), readFileSync: vi.fn(real.readFileSync) };
});
const real = await vi.importActual("node:fs");

const BUSY = 5;
const PLAIN = /\(lock folder [^)]*\)$/;
/** A live owner on this host that is not this process. */
const LIVE = { pid: process.ppid, hostname: hostname() };
/** Root writes into any folder, so the rows that need a folder that can't be written skip there. */
const ordinary = process.geteuid?.() !== 0;

let folder;
let path;
beforeEach(() => {
	folder = scratch();
	path = join(folder, "a.db");
	writeFileSync(path, "");
});
afterEach(() => {
	vi.mocked(renameSync).mockReset().mockImplementation(real.renameSync);
	vi.mocked(readFileSync).mockReset().mockImplementation(real.readFileSync);
	chmodSync(folder, 0o755);
	cleanup();
});

const refusal = (code) => Object.assign(new Error(code), { code });

/** One open by each path, sync and async, without waiting; returns the lock kind, or the error. */
async function opens() {
	const seen = [];
	for (const call of ["prepareSync", "prepare"]) {
		const driver = create({ timeout: 0 });
		try {
			await driver[call](path);
			seen.push({ kind: driver.held(path) });
			driver.release(path);
		} catch (error) {
			seen.push({ number: error.number, message: error.message });
		}
	}
	return seen;
}
const twice = (value) => [value, value];
const busy = (message) => twice({ number: BUSY, message: expect.stringMatching(message) });

describe.each(["EPERM", "EACCES"])("where renaming onto an existing folder answers %s, as on Windows", (code) => {
	beforeEach(() => {
		vi.mocked(renameSync).mockImplementation((from, to) => {
			if (real.existsSync(to)) throw refusal(code);
			return real.renameSync(from, to);
		});
	});

	it("keeps a second open out while the owner runs", async () => {
		plantLock(`${path}.lock`, LIVE);
		expect(await opens()).toEqual(busy(PLAIN));
	});

	it("lets the next open in after a crash", async () => {
		for (const call of ["prepareSync", "prepare"]) {
			plantLock(`${path}.lock`);
			const driver = create({ timeout: 0 });
			await driver[call](path);
			expect(driver.held(path)).toBe("beside");
			driver.release(path);
			expect(existsSync(`${path}.lock`)).toBe(false);
		}
	});
});

it("tries again when the refused rename finds nothing there any more", async () => {
	vi.mocked(renameSync).mockImplementationOnce(() => {
		throw refusal("EPERM");
	});
	const driver = create({ timeout: 0 });
	driver.prepareSync(path);
	expect(driver.held(path)).toBe("beside");
	driver.release(path);
});

it("gives up when the rename stays refused with nothing there", () => {
	vi.mocked(renameSync).mockImplementation(() => {
		throw refusal("EPERM");
	});
	expect(() => create({ timeout: 0 }).prepareSync(path)).toThrow(/EPERM/);
});

describe.skipIf(!ordinary)("a folder that can't be written (not as root: skipped when run as root)", () => {
	const closed = () => chmodSync(folder, 0o555);

	it("is busy while the lock there belongs to a running process", async () => {
		plantLock(`${path}.lock`, LIVE);
		closed();
		expect(await opens()).toEqual(busy(PLAIN));
	});

	it('is busy for another machine\'s lock, and names lock: "temp" as the way past it', async () => {
		plantLock(`${path}.lock`, { hostname: "other-host.example" });
		closed();
		expect(await opens()).toEqual(busy(/taken on another machine.*open it with lock: "temp"\.$/));
		const driver = create({ timeout: 0 });
		driver.prepareSync(path, { lock: "temp" });
		expect(driver.held(path)).toBe("temp");
		driver.release(path);
	});

	it("still takes the temporary lock when no lock is there (as before)", async () => {
		closed();
		expect(await opens()).toEqual(twice({ kind: "temp" }));
	});
});

it("leaves a lock alone whose record can't be read once the takeover has begun", () => {
	plantLock(`${path}.lock`, "not a record");
	const record = join(`${path}.lock`, "owner.json");
	let reads = 0;
	vi.mocked(readFileSync).mockImplementation((target, ...rest) => {
		if (target === record && ++reads === 2) {
			// Between the two reads another process takes the lock, and this read of its record fails.
			writeFileSync(record, JSON.stringify({ ...LIVE, started: "x" }));
			throw refusal("EIO");
		}
		return real.readFileSync(target, ...rest);
	});
	expect(() => create({ timeout: 0 }).prepareSync(path)).toThrow(expect.objectContaining({ number: BUSY }));
	expect(JSON.parse(real.readFileSync(record, "utf8")).pid).toBe(process.ppid);
});

// Two real users need root in a user namespace with extra ids (k3s-test --multi-user: `unshare -U --map-users=auto
// --map-groups=auto -r`). Set LSW_REQUIRE_USERS=1 to fail where these rows would be skipped.
const users =
	process.geteuid?.() === 0
		? real
				.readFileSync("/proc/self/uid_map", "utf8")
				.trim()
				.split("\n")
				.flatMap((line) => {
					const [inside, , count] = line.trim().split(/\s+/).map(Number);
					return Array.from({ length: Math.min(count, 3) }, (_, at) => inside + at);
				})
				.filter((id) => id > 0)
		: [];

it.runIf(process.env.LSW_REQUIRE_USERS === "1")("has the user namespace the second-user rows need", () => {
	expect(users.length).toBeGreaterThanOrEqual(2);
});

describe.skipIf(users.length < 2)(
	"a second user who can't write the folder (needs a user namespace: skipped in CI and in a plain run)",
	() => {
		const CHILD = fileURLToPath(new URL("./fs-mode-child.mjs", import.meta.url));
		const as = (uid) => ({ encoding: "utf8", env: { ...process.env, LSW_DROP: `${uid}:${uid}` } });

		it("is kept out while the first user has it open", async () => {
			const [first, second] = users;
			chmodSync(folder, 0o755);
			const dir = join(folder, "shared");
			mkdirSync(dir);
			chownSync(dir, first, first);
			const shared = join(dir, "a.db");
			expect(spawnSync(process.execPath, [CHILD, "make", shared, "022", "666"], as(first)).status).toBe(0);
			const holder = spawn(process.execPath, [CHILD, "hold", shared, "022"], { ...as(first), stdio: ["pipe", "pipe", "inherit"] });
			const exited = new Promise((resolve) => holder.on("exit", resolve));
			try {
				await new Promise((resolve, reject) => {
					holder.stdout.on("data", (chunk) => String(chunk).includes("open") && resolve());
					holder.on("exit", () => reject(new Error("holder exited")));
				});
				const other = spawnSync(process.execPath, [CHILD, "read", shared, "022", "300"], { ...as(second), timeout: 20_000 });
				expect({ status: other.status, out: other.stdout.trim() }).toEqual({
					status: 1,
					out: expect.stringMatching(/locked by another process/)
				});
			} finally {
				holder.kill("SIGKILL");
				await exited;
			}
		});
	}
);
