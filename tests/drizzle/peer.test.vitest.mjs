/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/drizzle/peer.test.vitest.mjs
 *	@Date: 2026-12-07T18:48:39-08:00 (1796698119)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-07T18:55:52-08:00 (1796698552)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The optional `drizzle-orm` peer range takes both supported lines, 0.45 and 1.0 (its release candidates
 * included), and the drizzle-orm versions the lockfile installs for the tests fall inside it.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { describe, expect, it } from "vitest";

const read = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../${name}`, import.meta.url)), "utf8"));
const manifest = read("package.json");
const range = manifest.peerDependencies["drizzle-orm"];

describe("the drizzle-orm peer range", () => {
	it("is a valid range and stays optional", () => {
		expect(semver.validRange(range)).not.toBeNull();
		expect(manifest.peerDependenciesMeta["drizzle-orm"].optional).toBe(true);
	});

	it.each(["0.45.0", "0.45.4", "0.45.99", "1.0.0-rc.1", "1.0.0-rc.3", "1.0.0-rc.6", "1.0.0", "1.4.2"])("accepts %s", (version) => {
		expect(semver.satisfies(version, range)).toBe(true);
	});

	it.each(["0.44.7", "0.46.0", "1.0.0-beta.22", "2.0.0"])("refuses %s", (version) => {
		expect(semver.satisfies(version, range)).toBe(false);
	});

	it("covers the drizzle-orm versions the lockfile installs for the tests (0.45 and the 1.0 alias)", () => {
		const { packages } = read("package-lock.json");
		const installed = packages["node_modules/drizzle-orm"].version;
		const alias = packages["node_modules/drizzle-orm-v1"];
		expect(installed).toMatch(/^0\.45\./);
		expect(alias.name).toBe("drizzle-orm");
		expect(semver.major(alias.version)).toBe(1);
		expect(semver.satisfies(installed, range)).toBe(true);
		expect(semver.satisfies(alias.version, range)).toBe(true);
	});
});
