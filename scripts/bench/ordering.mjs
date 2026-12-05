/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: scripts/bench/ordering.mjs
 *	@Date: 2026-12-04T07:48:03-08:00 (1796399283)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-04T07:48:03-08:00 (1796399283)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Fair comparison probe for the kind-aware ordering helper: full-table `ORDER BY` over a mixed-kind
 * dataset (null, numbers, booleans and text), the helper's recipe against native ordering.
 *
 * Two columns carry the same values:
 *   - `json`  — a JSON/text column: every row holds one JSON scalar, the way hosts store JavaScript-typed values;
 *   - `typed` — a plain column where each value keeps its own storage class (booleans bound as 1 and 0).
 *
 * Legs (every kind-aware leg is checked to return the same rows as its native leg):
 *   - `json text`          — `ORDER BY v` on the JSON column: what a raw text sort gives without the helper;
 *   - `json native`        — `ORDER BY json_extract(v, '$')`: native ordering of the extracted values;
 *   - `json udf generic`   — `ORDER BY kind_rank(json_extract(v, '$')), json_extract(v, '$')` with `kind_rank` registered
 *                            through a wrapper function, so every row goes through JavaScript (what the helper cost before
 *                            registering `kinds.rank` itself got a fast path);
 *   - `json udf`           — the same recipe with `kinds.rank` registered directly (the documented way);
 *   - `json sql`           — the recipe as SQL: `ORDER BY ${kinds.sql("json_extract(v, '$')")}, json_extract(v, '$')`;
 *   - `typed native`       — `ORDER BY v` on the typed column, where SQLite already orders by storage class;
 *   - `typed udf generic`, `typed udf`, `typed sql` — the same three kind-aware forms on the typed column.
 *
 * The comparison is fair by construction:
 *   - one prepared statement per leg, one full sort per sample, the whole table every time;
 *   - rounds are interleaved with the leg order rotated every round, so a warming cache favours no leg;
 *   - medians and p95 are reported, with every per-round sample, so the spread is visible;
 *   - the sorted id sequences are checked against each other, so a leg that silently changed the order fails loudly.
 *
 *   npm run build
 *   node scripts/bench/ordering.mjs [rows] [rounds]
 *
 * Results as of the write-up are in the README's kind-aware ordering section; rerun this script there when the
 * helper or the sorter changes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import sqlite from "../../dist/index.mjs";

const rows = Number(process.argv[2] ?? 5000);
const rounds = Number(process.argv[3] ?? 15);

/** A small seeded PRNG (Lehmer), so every run sorts the same dataset. */
function random(seed) {
	return () => {
		seed = (seed * 48271) % 2147483647;
		return (seed - 1) / 2147483646;
	};
}

/** The mixed dataset: one JSON scalar per row (15% null, 30% number, 15% boolean, 40% text). */
function dataset(size) {
	const next = random(20261204);
	const values = [];
	for (let at = 0; at < size; at++) {
		const pick = next();
		if (pick < 0.15) values.push(null);
		else if (pick < 0.45) values.push(next() < 0.7 ? Math.floor(next() * 100000) : next() * 1000);
		else if (pick < 0.6) values.push(next() < 0.5);
		else values.push(`row-${Math.floor(next() * size).toString(36)}-${Math.floor(next() * 1e6).toString(36)}`);
	}
	return values;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

function p95(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
}

const directory = mkdtempSync(join(tmpdir(), "bench-ordering-"));
const db = await sqlite.open(join(directory, "ordering.db"), { storage: "memory" });
try {
	const values = dataset(rows);
	db.execute("create table json (id integer primary key, v); create table typed (id integer primary key, v)");
	const intoJson = db.prepare("insert into json (v) values (?)");
	const intoTyped = db.prepare("insert into typed (v) values (?)");
	db.transaction(() => {
		for (const value of values) {
			intoJson.run(value === null ? "null" : value === true ? "true" : value === false ? "false" : JSON.stringify(value));
			intoTyped.run(value);
		}
	})();
	intoJson.close();
	intoTyped.close();

	db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
	// A wrapper is a different function, so it takes the general path: every row's value is read into JavaScript.
	db.fn.scalar("kind_rank_generic", (value) => sqlite.kinds.rank(value), { deterministic: true });
	const json = "json_extract(v, '$')";

	const legs = {
		"json text": db.prepare("select id from json order by v"),
		"json native": db.prepare("select id from json order by json_extract(v, '$')"),
		"json udf generic": db.prepare(`select id from json order by kind_rank_generic(${json}), ${json}`),
		"json udf": db.prepare(`select id from json order by kind_rank(${json}), ${json}`),
		"json sql": db.prepare(`select id from json order by ${sqlite.kinds.sql(json)}, ${json}`),
		"typed native": db.prepare("select id from typed order by v"),
		"typed udf generic": db.prepare("select id from typed order by kind_rank_generic(v), v"),
		"typed udf": db.prepare("select id from typed order by kind_rank(v), v"),
		"typed sql": db.prepare(`select id from typed order by ${sqlite.kinds.sql("v")}, v`)
	};

	// The helper must not change the result: the recipe agrees with native extraction, on both columns.
	const agree = (left, right) => JSON.stringify(left) === JSON.stringify(right);
	const checks = [
		["json native", "json udf generic"],
		["json native", "json udf"],
		["json native", "json sql"],
		["typed native", "typed udf generic"],
		["typed native", "typed udf"],
		["typed native", "typed sql"]
	];
	for (const [left, right] of checks) {
		if (!agree(legs[left].raw.all(), legs[right].raw.all())) throw new Error(`the ${right} ordering diverged from ${left}`);
	}

	const samples = Object.fromEntries(Object.keys(legs).map((name) => [name, []]));
	const names = Object.keys(legs);
	for (let round = 0; round < rounds; round++) {
		// Rotate the leg order every round, so no leg always runs first (or last) against a warming cache.
		const order = names.map((_, at) => names[(at + round) % names.length]);
		for (const name of order) {
			const started = performance.now();
			legs[name].raw.all();
			samples[name].push(performance.now() - started);
		}
	}

	console.log(`rows=${rows} rounds=${rounds} node=${process.version} platform=${process.platform}-${process.arch}`);
	console.log(`cpu=${os.cpus()[0].model.trim()} cores=${os.cpus().length} memory=${Math.round(os.totalmem() / 2 ** 30)} GiB`);
	console.log("leg                  median     p95      samples (ms per full sort)");
	for (const name of names) {
		const line = `${name.padEnd(20)} ${median(samples[name]).toFixed(3).padStart(7)} ${p95(samples[name]).toFixed(3).padStart(7)}   [${samples[name].map((value) => value.toFixed(2)).join(", ")}]`;
		console.log(line);
	}
	for (const leg of Object.values(legs)) leg.close();
} finally {
	db.close();
	rmSync(directory, { recursive: true, force: true });
}
