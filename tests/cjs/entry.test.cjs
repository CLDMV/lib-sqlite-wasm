/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/cjs/entry.test.cjs
 *	@Date: 2026-11-25T00:47:55-08:00 (1795596475)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-04T07:57:59-08:00 (1796399879)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const dist = path.resolve(__dirname, "..", "..", "dist");

// Run after `npm run build`: checks that the built CommonJS entry re-exports the built ESM entry.
test("dist/index.cjs re-exports dist/index.mjs", () => {
	const cjs = require(path.join(dist, "index.cjs"));
	// Node's require(esm) adds __esModule when the module has a default export.
	assert.deepEqual(Object.keys(cjs).sort(), ["__esModule", "default", "err", "error", "kinds", "open", "openSync", "ready"]);
	assert.equal(cjs.default.open, cjs.open);
	assert.equal(cjs.err, cjs.error);
	assert.equal(cjs.kinds.rank(null), 0);
});

// The generic shim returns the module object when the entry exports several distinct values: the same keys and values as import.
test("dist/index.cjs returns the same keys and values as import", async () => {
	const esm = await import(pathToFileURL(path.join(dist, "index.mjs")).href);
	const cjs = require(path.join(dist, "index.cjs"));
	assert.equal(typeof cjs, "object");
	const keys = (value) =>
		Object.keys(value)
			.filter((key) => key !== "__esModule")
			.sort();
	assert.deepEqual(keys(cjs), keys(esm));
	for (const key of keys(esm)) assert.equal(cjs[key], esm[key], `${key} is a different value`);
});

// require(esm) can't wait for top-level await, so the wasm must load lazily; this opens a database through the shim.
test("dist/index.cjs opens a memory database", async () => {
	const { open } = require(path.join(dist, "index.cjs"));
	const db = await open("cjs.db", { storage: "memory" });
	db.execute("create table t(x); insert into t values ('from cjs');");
	assert.deepEqual(db.prepare("select x, sqlite_version() as v from t").get(), {
		x: "from cjs",
		v: require("../../sqlite.version.json").sqlite.version
	});
	db.close();
});

// The shim is generic, so exercise its single-value branch against a stub entry: copy src/index.cjs next to a stub index.mjs
// that exports one function under a default and a named alias. The result is that function with .default and every name attached.
test("the shim returns a single exported value with .default and every ESM name attached", () => {
	const root = path.resolve(__dirname, "..", "..");
	fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
	const dir = fs.mkdtempSync(path.join(root, "tmp", "shim-single-"));
	try {
		fs.copyFileSync(path.join(root, "src", "index.cjs"), path.join(dir, "index.cjs"));
		fs.writeFileSync(path.join(dir, "index.mjs"), "export function fn(x) { return x + 1; }\nexport { fn as default, fn as alias };\n");
		const script = `
			const cjs = require("./index.cjs");
			import("./index.mjs").then((esm) => {
				console.log(JSON.stringify({
					isFn: typeof cjs === "function",
					isDefault: cjs === esm.default,
					defaultSelf: cjs.default === cjs,
					names: ["fn", "alias"].every((k) => cjs[k] === cjs),
					call: cjs(1)
				}));
			});
		`;
		const res = spawnSync(process.execPath, ["-e", script], { cwd: dir, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		assert.deepEqual(JSON.parse(res.stdout), { isFn: true, isDefault: true, defaultSelf: true, names: true, call: 2 });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
