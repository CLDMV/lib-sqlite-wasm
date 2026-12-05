/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: scripts/bench/browser.mjs
 *	@Date: 2026-12-04T00:00:00-08:00 (1796371200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-04T00:00:00-08:00 (1796371200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The browser/OPFS performance probe: headless Chromium (Playwright) driving the library's
 * worker client over http, timing open+close cycles, keyed reads, batched and autocommit writes, backup,
 * attach, and two-tab contention through the share path. Every workload is timed inside the page, not
 * across the driver wire. Results print between markers for docs/BENCHMARKS.md's browser section.
 *
 * Run from a built tree with the Playwright browser installed:
 *
 *   npm run build
 *   pnpm exec playwright install chromium-headless-shell
 *   node scripts/bench/browser.mjs [ops]
 *
 * The page is served from the repo's dist over 127.0.0.1 http (OPFS needs a secure context); the worker
 * script and the client import the built dist over that origin, the way a consumer's app would.
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { join, extname } from "node:path";
import { tmpdir } from "node:os";

const ops = Number(process.argv[2] ?? 1000);
const root = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), "browser-bench-"));

const WORKER_SOURCE = `import { listen } from "/dist/worker/host.mjs";
listen(globalThis, { wasm: new URL("/dist/sqlite3.wasm", location.origin) });
`;

// The single-tab bench page: every workload runs in-page and parks its JSON on window.__results.
const PAGE = `<!doctype html>
<html><body><script type="module">
import client from "/dist/worker/client.mjs";

const OPS = ${ops};
const SCHEMA = "create table bench_records (owner text not null, id text not null, data text not null, primary key (owner, id))";
const owner = "@cldmv/acme-ext-bench";
const id = (i) => "019f0000-0000-7000-8000-" + String(i).padStart(12, "0");
const row = (i) => [owner, id(i), JSON.stringify({ text: "x".repeat(200), n: i })];
const INSERT = "insert into bench_records (owner, id, data) values (?, ?, ?)";
const SELECT = "select id, data from bench_records where owner = ? and id = ?";

const results = {};
const fresh = async (name) => {
	const db = await client.connect("/db-worker.mjs", name, { journal: "wal" });
	db.execute("drop table if exists bench_records");
	db.execute(SCHEMA);
	return db;
};

// open+close cycles on fresh files: each connect starts a worker and opens the OPFS file
{
	const cycles = 100;
	const t0 = performance.now();
	for (let i = 0; i < cycles; i++) {
		const db = await client.connect("/db-worker.mjs", "cycle-" + i + ".db", { journal: "wal" });
		await db.close();
	}
	results.openCloseMsPerCycle = (performance.now() - t0) / cycles;
}

// keyed reads over a 1k-row set
{
	const db = await fresh("reads.db");
	const insert = db.prepare(INSERT);
	await db.transaction(() => { for (let i = 0; i < 1000; i++) insert.run(...row(i)); });
	const select = db.prepare(SELECT);
	for (let i = 0; i < 20; i++) select.get(owner, id(i));
	const t0 = performance.now();
	for (let i = 0; i < 2000; i++) await select.get(owner, id(i % 1000));
	results.keyedReadMsPerRead = (performance.now() - t0) / 2000;
	await db.close();
}

// batched writes: 10 transactions of OPS/10 rows
{
	const db = await fresh("batched.db");
	const insert = db.prepare(INSERT);
	const t0 = performance.now();
	for (let t = 0; t < 10; t++) {
		await db.transaction(() => { for (let i = 0; i < OPS / 10; i++) insert.run(...row(t * (OPS / 10) + i)); });
	}
	results.batchedWriteMsPerOp = (performance.now() - t0) / OPS;
	await db.close();
}

// autocommit writes: OPS single-row inserts, each its own transaction
{
	const db = await fresh("auto.db");
	const insert = db.prepare(INSERT);
	const t0 = performance.now();
	for (let i = 0; i < OPS; i++) await insert.run(...row(i));
	results.autocommitWriteMsPerOp = (performance.now() - t0) / OPS;
	await db.close();
}

// backup through the worker path: 1k rows, five backups, median
{
	const db = await fresh("backup-src.db");
	const insert = db.prepare(INSERT);
	await db.transaction(() => { for (let i = 0; i < 1000; i++) insert.run(...row(i)); });
	const times = [];
	for (let i = 0; i < 5; i++) {
		const t0 = performance.now();
		await db.backup("backup-target-" + i + ".db");
		times.push(performance.now() - t0);
	}
	times.sort((a, b) => a - b);
	results.backupMs = times[2];
	await db.close();
}

// attach through the worker path: cross-db copy of 1k rows
{
	const main = await fresh("attach-main.db");
	const other = await client.connect("/db-worker.mjs", "attach-other.db", { journal: "wal" });
	other.execute(SCHEMA);
	await other.close();
	const insert = main.prepare(INSERT);
	await main.transaction(() => { for (let i = 0; i < 1000; i++) insert.run(...row(i)); });
	await main.attach("attach-other.db", "att");
	const t0 = performance.now();
	await main.execute("insert into att.bench_records select * from main.bench_records");
	results.attachCopy1000RowsMs = performance.now() - t0;
	results.attachCopiedRows = (await main.prepare("select count(*) as n from att.bench_records").get()).n;
	await main.close();
}

window.__results = results;
window.__ready = true;
</script></body></html>
`;

// The two-tab contention page: connects to the shared database through the share path, creates the
// schema if needed, and exposes a one-turn writer with 1 ms busy backoff.
const TAB_PAGE = `<!doctype html>
<html><body><script type="module">
import client from "/dist/worker/client.mjs";
const params = new URLSearchParams(location.search);
const tab = params.get("tab");
const base = Number(params.get("base"));
const name = params.get("db");
const db = await client.connect("/db-worker.mjs", name, { journal: "wal", share: true });
await db.execute("create table if not exists bench_records (owner text not null, id text not null, data text not null, primary key (owner, id))");
const INSERT = "insert into bench_records (owner, id, data) values (?, ?, ?)";
const insert = db.prepare(INSERT);
const owner = "@cldmv/acme-ext-bench";
const id = (i) => "019f0000-0000-7000-8000-" + String(i).padStart(12, "0");
window.__turn = async (turn, turns) => {
	const t0 = performance.now();
	let retries = 0;
	for (let t = 0; t < turns; t++) {
		for (;;) {
			try {
				db.execute("begin immediate");
				await insert.run(owner, id(base + turn + t), JSON.stringify({ tab, t }));
				db.execute("commit");
				break;
			} catch (error) {
				retries++;
				window.__lastError = String(error && error.message ? error.message : error).slice(0, 200);
				const spin = performance.now();
				while (performance.now() - spin < 1) {}
			}
		}
	}
	return { ms: performance.now() - t0, retries };
};
window.__count = async () => { try { return (await db.prepare("select count(*) as n from bench_records").get()).n; } catch (error) { return { error: String(error && error.message ? error.message : error).slice(0, 200) }; } };
window.__tabReady = true;
</script></body></html>
`;

const TYPES = { ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm", ".html": "text/html" };
const server = createServer((request, response) => {
	const url = new URL(request.url ?? "/", "http://127.0.0.1");
	const end = (code, body, type) => {
		response.writeHead(code, { "content-type": type ?? "text/plain", "cache-control": "no-store" });
		response.end(body);
	};
	if (url.pathname === "/db-worker.mjs") return end(200, WORKER_SOURCE, "text/javascript");
	if (url.pathname === "/") return end(200, PAGE, "text/html");
	if (url.pathname === "/tab") return end(200, TAB_PAGE, "text/html");
	if (url.pathname.startsWith("/dist/")) {
		const file = join(root, url.pathname.slice(1));
		if (!file.startsWith(join(root, "dist")) || !existsSync(file)) return end(404, "not found");
		return end(200, readFileSync(file), TYPES[extname(file)] ?? "application/octet-stream");
	}
	end(404, "not found");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const { chromium } = await import("playwright");
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage();
page.on("pageerror", (error) => console.error("page error:", String(error).slice(0, 300)));
page.on("console", (message) => {
	if (message.type() === "error") console.error("console error:", message.text().slice(0, 300));
});

const out = { startedAt: new Date().toISOString(), ops, browser: "chromium-headless-shell" };
await page.goto(`http://127.0.0.1:${port}/`);
await page.waitForFunction(() => window.__ready === true, undefined, { timeout: 180000 });
out.singleTab = await page.evaluate(() => window.__results);

// two-tab contention through the share path: both tabs connect to one shared database, the driver
// alternates one-turn writes, each tab times its own turns (busy retries included).
const sharedName = `shared-${process.pid}.db`;
const tabA = await context.newPage();
const tabB = await context.newPage();
await tabA.goto(`http://127.0.0.1:${port}/tab?tab=A&base=100000&db=${sharedName}`);
await tabB.goto(`http://127.0.0.1:${port}/tab?tab=B&base=600000&db=${sharedName}`);
await tabA.waitForFunction(() => window.__tabReady === true, undefined, { timeout: 180000 });
await tabB.waitForFunction(() => window.__tabReady === true, undefined, { timeout: 180000 });
{
	const turns = 50;
	const totalMs = { A: 0, B: 0 };
	const retries = { A: 0, B: 0 };
	for (let i = 0; i < turns; i++) {
		for (const [tab, tabPage] of [
			["A", tabA],
			["B", tabB]
		]) {
			const r = await tabPage.evaluate((turn) => window.__turn(turn, 1), i);
			totalMs[tab] += r.ms;
			retries[tab] += r.retries;
		}
	}
	out.twoTab = {
		turnsPerTab: turns,
		totalMsA: Math.round(totalMs.A),
		totalMsB: Math.round(totalMs.B),
		retriesA: retries.A,
		retriesB: retries.B,
		lastErrorTabA: await tabA.evaluate(() => window.__lastError ?? null),
		lastErrorTabB: await tabB.evaluate(() => window.__lastError ?? null),
		rowsLanded: await tabA.evaluate(() => window.__count())
	};
}

await browser.close();
server.close();
rmSync(scratch, { recursive: true, force: true });
out.finishedAt = new Date().toISOString();
console.log("=====BROWSER-BENCH-BEGIN");
console.log(JSON.stringify(out, null, "\t"));
console.log("=====BROWSER-BENCH-END");
