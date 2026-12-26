# @cldmv/sqlite-wasm

SQLite 3.54.1 compiled to WebAssembly, with one build and one API for Node.js and browsers. Databases are real files on disk in Node, OPFS in a browser worker, or memory anywhere. The API is synchronous wherever the storage is (Node, browser workers), and there is an async client for the browser main thread. Database files are standard SQLite files: ones written by native SQLite open here and the other way round.

The module is built from SQLite's own source archive with wasi-sdk, with no Emscripten runtime and no fork of another wasm SQLite project. SQLite's generators produce the amalgamation from the archive, and nothing in it is patched. The wasm is built in CI from a pinned SQLite version and hash; nothing binary is committed.

- Node.js (real files, owner lock between processes) and browser workers (OPFS, Web Locks)
- WAL by default, with the standard on-disk format
- User-defined functions, aggregates, window functions and collations
- Backup, serialize, attach, checkpoint
- Optional [Drizzle ORM](https://orm.drizzle.team) driver, sync and async
- Several browser tabs can share one database

[![npm version]][npm_version_url] [![npm downloads]][npm_downloads_url] [![GitHub downloads]][github_downloads_url] [![Last commit]][last_commit_url] [![npm last update]][npm_last_update_url] [![coverage]][coverage_url]

[![Contributors]][contributors_url] [![Sponsor shinrai]][sponsor_url]

## ✨ What's New

### Latest: v0.6.1 (December 2026)

- **No hang on a link to a missing file** ([#112](https://github.com/CLDMV/lib-sqlite-wasm/issues/112)) — on Linux and macOS it fails with `SQLITE_CANTOPEN`.
- **Files beside a database, and the owner lock** ([#108](https://github.com/CLDMV/lib-sqlite-wasm/issues/108)) — the journal, WAL and super-journal follow the database's permissions; a lock that is there is read before anything else is decided, so a second user who can't write the folder no longer gets past it; a lock whose record can't be read counts as in use. Dev tooling: `@cldmv/fix-headers` 2.9.0, `@cldmv/configs` 1.8.1 and `@cldmv/vitest-runner` 2.2.4 ([#100](https://github.com/CLDMV/lib-sqlite-wasm/pull/100), [#102](https://github.com/CLDMV/lib-sqlite-wasm/pull/102), [#103](https://github.com/CLDMV/lib-sqlite-wasm/pull/103), [#104](https://github.com/CLDMV/lib-sqlite-wasm/pull/104), [#105](https://github.com/CLDMV/lib-sqlite-wasm/pull/105), [#107](https://github.com/CLDMV/lib-sqlite-wasm/pull/107)). The pre-commit hook also installs from a git worktree.
- [View full v0.6.1 Changelog](https://github.com/CLDMV/lib-sqlite-wasm/blob/master/docs/changelog/v0/v0.6.1.md)

### Recent Releases

- **v0.6.0** (December 2026) — `db.proxy.sync`, the synchronous form of `db.proxy` on the synchronous database ([Changelog](https://github.com/CLDMV/lib-sqlite-wasm/blob/master/docs/changelog/v0/v0.6.0.md))
- **v0.5.0** (December 2026) — `sqlite.openSync()` and `sqlite.ready()`, drizzle-orm 1.0 support in the `./drizzle` entry, and owner lock fixes ([Changelog](https://github.com/CLDMV/lib-sqlite-wasm/blob/master/docs/changelog/v0/v0.5.0.md))
- **v0.4.0** (December 2026) — `db.proxy` on the synchronous database for `drizzle(db.proxy)` from `drizzle-orm/sqlite-proxy`, `proxy` typed for Drizzle, and `backup()` waits for the copy's files to be released ([Changelog](https://github.com/CLDMV/lib-sqlite-wasm/blob/master/docs/changelog/v0/v0.4.0.md))
- **v0.3.0** (December 2026) — file storage correct under failure (`VACUUM INTO`, attach and backup write real files, `SQLITE_FULL` on a full disk), much faster reads, opt-in `sqlite.kinds` ordering, `db.vacuum()`, the `wait` option and Node 18 support ([Changelog](https://github.com/CLDMV/lib-sqlite-wasm/blob/master/docs/changelog/v0/v0.3.0.md))

## Contents

- [What's New](#-whats-new)
- [Install](#install)
- [Quick start](#quick-start)
- [API](#api)
- [Storage and journal modes](#storage-and-journal-modes)
- [Locking](#locking)
- [Browser: worker and host](#browser-worker-and-host)
- [Multi-tab sharing](#multi-tab-sharing)
- [Drizzle](#drizzle)
- [What is compiled in](#what-is-compiled-in)
- [Requirements](#requirements)
- [Development](#development)
- [License](#license)

## Install

```sh
npm install @cldmv/sqlite-wasm
```

Drizzle support is optional. Install `drizzle-orm` (`^0.45.0` or `^1.0.0-rc.1`) next to it if you want it.

### Entry points

| Import                       | What it is                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@cldmv/sqlite-wasm`         | `sqlite.open()` and `sqlite.error`. ESM and CommonJS (`require()` needs Node.js `^20.19.0` or `>=22.13.0`). Works in Node and inside a browser worker. |
| `@cldmv/sqlite-wasm/host`    | Worker side of the main-thread client: `host.listen(self)`. ESM only.                                                                                  |
| `@cldmv/sqlite-wasm/worker`  | Main-thread client: `client.connect(workerUrl, path, options)`. ESM only.                                                                              |
| `@cldmv/sqlite-wasm/drizzle` | `drizzle()`, `migrate()` and the `bytes()` column. ESM and CommonJS.                                                                                   |

Nothing runs at import time. The wasm module is compiled and instantiated by the first `sqlite.open()`.

## Quick start

### Node.js

```js
import sqlite from "@cldmv/sqlite-wasm";

const db = await sqlite.open("app.sqlite3");

db.execute("CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");

const insert = db.prepare("INSERT INTO note (body) VALUES (?)");
insert.run("hello"); // { changes: 1, rowid: 1 }

const add = db.transaction((bodies) => {
	for (const body of bodies) insert.run(body);
});
add(["one", "two", "three"]);

db.prepare("SELECT * FROM note WHERE id = ?").get(1); // { id: 1, body: "hello" }
db.prepare("SELECT body FROM note").pluck.all(); // ["hello", "one", "two", "three"]

db.close();
```

`sqlite.open()` is the only async call. Everything after it is synchronous. With CommonJS:

```js
const sqlite = require("@cldmv/sqlite-wasm");
const db = await sqlite.open(":memory:");
```

### Opening synchronously

In Node, `sqlite.openSync(path, options?)` opens a database without a promise, for code that has to open one from inside a synchronous call (a migration pass, a registration hook). Await `sqlite.ready()` once first; it loads the wasm runtime, the file storage driver and the process helper that `openSync()` reads from.

```js
await sqlite.ready(); // once, at startup
const db = sqlite.openSync("app.sqlite3"); // later, anywhere
```

`openSync()` takes the same options as `open()` and returns the same `database`, with the same owner lock, stale-lock takeover and hot-journal handling. It never waits, so a database another live process has open fails at once with `SQLITE_BUSY`. These throw:

- calling it before `ready()` has finished (a first `open()` loads only part of what it needs, so it doesn't count);
- a `storage` other than files: `":memory:"`, `"memory"` and `"opfs"` aren't allowed;
- a `timeout` or `wait` above 0. `timeout` defaults to 0 here, not 5000.

### Browser

A persistent database lives in OPFS and OPFS's synchronous handles only exist in dedicated workers, so the database runs in a worker and the page talks to it through an async client. The worker file is three lines:

```js
// db-worker.mjs
import host from "@cldmv/sqlite-wasm/host";

host.listen(self);
```

The page connects to it:

```js
import client from "@cldmv/sqlite-wasm/worker";

const db = await client.connect(new URL("./db-worker.mjs", import.meta.url), "app.sqlite3");

await db.execute("CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
await db.prepare("INSERT INTO note (body) VALUES (?)").run("hello");
await db.prepare("SELECT * FROM note").all(); // [{ id: 1, body: "hello" }]
```

Inside a dedicated worker you can also use `sqlite.open()` directly and get the synchronous API on OPFS. `storage: "auto"` on the main thread throws; use the worker client, or `storage: "memory"`.

## API

Names are single lowercase words (`statement`, `database`, `row`). A few have a short alias, which is the same function under a second name. Aliases are listed next to their full names below and again in the [alias table](#aliases).

### `sqlite`

```js
import sqlite from "@cldmv/sqlite-wasm";
// or: import { open, error, err } from "@cldmv/sqlite-wasm";
```

| Member                              | Description                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `sqlite.open(path, options?)`       | Opens a database and resolves to a `database`.                                            |
| `sqlite.ready()`                    | Node only. Resolves once `openSync()` has what it needs loaded.                           |
| `sqlite.openSync(path, options?)`   | Node only. Opens a database at once; see [Opening synchronously](#opening-synchronously). |
| `sqlite.error` (alias `sqlite.err`) | The class of every error SQLite reports.                                                  |
| `sqlite.kinds.rank(value)`          | The rank of one value for [kind-aware ordering](#kind-aware-ordering).                    |

#### Open options

| Option     | Default    | Description                                                                                                                                                                                                                                                                                                                                                                    |
| ---------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage`  | `"auto"`   | `"auto"`, `"fs"`, `"opfs"` or `"memory"`. `"auto"` picks `fs` in Node and `opfs` in a dedicated browser worker. The paths `":memory:"` and `""` always use memory.                                                                                                                                                                                                             |
| `readonly` | `false`    | Open read-only.                                                                                                                                                                                                                                                                                                                                                                |
| `create`   | `true`     | Create the file if it does not exist (ignored when read-only).                                                                                                                                                                                                                                                                                                                 |
| `journal`  | `"wal"`    | `"wal"`, `"truncate"` or `"delete"`. See [journal modes](#journal-modes).                                                                                                                                                                                                                                                                                                      |
| `sync`     | `"normal"` | `PRAGMA synchronous`: `"off"`, `"normal"`, `"full"` or `"extra"`.                                                                                                                                                                                                                                                                                                              |
| `foreign`  | `true`     | Enforce foreign keys.                                                                                                                                                                                                                                                                                                                                                          |
| `timeout`  | `5000`     | Milliseconds to wait for a lock held by another process or tab, unless `wait` is given. Also the SQLite busy timeout.                                                                                                                                                                                                                                                          |
| `wait`     | `timeout`  | Milliseconds to wait for another process (Node) or tab (browser) to let go of the database. `0` fails at once, `Infinity` waits as long as it takes. Leaves the busy timeout alone, so `{ wait: 0 }` never waits on another process while connections in this process still wait `timeout` for each other. Applies to `open()`, `attach()`, `backup()` and `vacuum()` targets. |
| `bigint`   | `false`    | Return every INTEGER as a `bigint`. Integers outside the safe range are always `bigint`.                                                                                                                                                                                                                                                                                       |
| `lock`     | `"beside"` | Node only: how other processes are kept out. See [locking](#locking).                                                                                                                                                                                                                                                                                                          |

### `database`

```js
const db = await sqlite.open("app.sqlite3");
```

| Member                                                  | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db.prepare(sql, { bigint }?)` (alias `db.prep`)        | Compiles one statement and returns a `statement`. Throws if the SQL holds more than one statement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `db.execute(sql)` (alias `db.exec`)                     | Runs one or more statements and discards rows. Returns `db`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `db.transaction(callback)` (alias `db.tx`)              | Wraps `callback` so each call runs in a transaction. See [transactions](#transactions).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `db.pragma.get(name)`                                   | The first value `PRAGMA name` returns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `db.pragma.set(name, value)`                            | Runs `PRAGMA name = value` and returns the first value it returns, if any.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `db.pragma.all(name, argument?)`                        | Every row `PRAGMA name` (or `PRAGMA name(argument)`) returns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `db.fn.scalar(name, callback, options?)`                | Registers a scalar function.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `db.fn.aggregate(name, definition)` (alias `db.fn.agg`) | Registers an aggregate, or a window function when `inverse` is given.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `db.fn.collation(name, compare)`                        | Registers a collation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `await db.attach(path, schema, { storage }?)`           | Attaches another database file as `schema`. The target uses this database's storage unless `options.storage` says otherwise; from a memory connection the target is a file in the environment's persistent storage, and an in-memory database takes an explicit `storage: "memory"`.                                                                                                                                                                                                                                                                                                        |
| `await db.detach(schema)`                               | Detaches it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `await db.backup(target, { storage, schema }?)`         | Copies the database (or an attached `schema`) into the file `target` with SQLite's backup API, replacing what was there. The target uses this database's storage unless `options.storage` says otherwise — from a memory connection the copy is another in-memory database, and a file target takes an explicit `storage`.                                                                                                                                                                                                                                                                  |
| `await db.vacuum(target, { storage, schema }?)`         | Writes a compacted copy of the database (or an attached `schema`) into the new file `target`: `VACUUM INTO` with the target claimed on real storage first. Use it instead of a bare `VACUUM INTO` statement wherever files need preparing before SQLite opens them — in the browser (OPFS) a bare statement always fails with `SQLITE_CANTOPEN`; on Node both work. The target follows the same storage rule as `attach()`: this database's storage unless `options.storage` says otherwise, and files from a memory connection. Fails like `VACUUM INTO` when `target` already holds data. |
| `db.serialize(schema?)`                                 | The database (or an attached schema) as a `Uint8Array` holding an SQLite file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `db.checkpoint(mode?)` (alias `db.ckpt`)                | Runs a WAL checkpoint; `mode` is `"passive"` (default), `"full"`, `"restart"` or `"truncate"`. Returns `{ busy, log, checkpointed }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `db.proxy(sql, params, method)`                         | Drizzle's `sqlite-proxy` callback over the connection; resolves `{ rows }` as the worker client's does. See [Drizzle](#drizzle).                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `db.close()`                                            | Finalizes every statement and closes the connection. A WAL database is checkpointed and its `-wal` file removed, so native SQLite can open it afterwards. Calling it again does nothing.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `db.info.path`                                          | The path the database was opened with.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `db.info.storage`                                       | The storage driver in use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `db.info.lock`                                          | The lock in effect: `"beside"`, `"temp"`, the folder you passed, `"db"`, `"web"` (OPFS) or `"none"` (memory). `"beside"` reads `"temp"` when it fell back.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `db.info.open`                                          | Whether the connection is still open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `db.info.transaction`                                   | Whether a transaction is open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

`attach` and `detach` are async because opening a file in OPFS or taking an owner lock is. The `bigint` option of `db.prepare()` overrides the database's setting for that statement.

User-defined functions:

```js
db.fn.scalar("slug", (text) => text.toLowerCase().replaceAll(" ", "-"), { deterministic: true });

db.fn.aggregate("total", {
	start: 0,
	step: (sum, value) => sum + value,
	result: (sum) => sum
});

db.fn.collation("by_length", (a, b) => a.length - b.length);
```

Function options are `deterministic`, `variadic` (accept any number of arguments instead of the callback's declared count) and `bigint` (pass INTEGER arguments as `bigint`). An aggregate's `start` is the initial accumulator, or a function returning a fresh one for each group. Adding `inverse` makes it a window function. If a callback throws, the statement fails with that same exception.

### `statement`

| Member                                            | Description                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `stmt.run(...parameters)`                         | Executes the statement and returns `{ changes, rowid }`.                                              |
| `stmt.get(...parameters)`                         | The first row as an object, or `undefined`.                                                           |
| `stmt.all(...parameters)`                         | Every row as an object.                                                                               |
| `stmt.iterate(...parameters)` (alias `stmt.iter`) | An iterator over the rows. The statement cannot run again until the iterator finishes or is returned. |
| `stmt.raw.get / .all / .iterate` (alias `.iter`)  | Rows as positional arrays.                                                                            |
| `stmt.pluck.get / .all`                           | The first column only.                                                                                |
| `stmt.expand.get / .all`                          | Rows grouped by source table: `{ table: { column: value } }`, with `"$"` for expressions.             |
| `stmt.bind(...parameters)`                        | Fixes the parameters for every later run, which must then pass none. Callable once. Returns `stmt`.   |
| `stmt.columns()` (alias `stmt.cols`)              | Describes the result columns: `{ name, column, table, database, type }`.                              |
| `stmt.close()`                                    | Finalizes the statement.                                                                              |
| `stmt.info.sql`                                   | The SQL text.                                                                                         |
| `stmt.info.reader`                                | Whether the statement returns rows.                                                                   |
| `stmt.info.readonly`                              | Whether it leaves the database unchanged.                                                             |

`get`, `all` and `iterate` throw on a statement that returns no rows; use `run()` for those.

Parameters are positional (`stmt.run("a", 1)`) or one object of named values whose keys have no `:`, `@` or `$` prefix (`stmt.run({ name: "a" })` for `:name`). Statements are finalized by `close()`, by `db.close()` and, as a safety net, by a `FinalizationRegistry`, so a forgotten statement does not keep the database locked.

### Values

| JavaScript            | SQLite                                           |
| --------------------- | ------------------------------------------------ |
| `null`, `undefined`   | `NULL`                                           |
| safe integer `number` | `INTEGER`                                        |
| other `number`        | `REAL`                                           |
| `bigint`              | `INTEGER` (throws if it does not fit in 64 bits) |
| `boolean`             | `INTEGER` 1 or 0                                 |
| `string`              | `TEXT` (UTF-8, embedded NUL kept)                |
| `Uint8Array`          | `BLOB`                                           |

Reading goes the other way: INTEGER is a `number` when it fits in the safe range and a `bigint` otherwise (always `bigint` with `bigint: true`), REAL is a `number`, TEXT a `string`, BLOB a fresh `Uint8Array`, NULL `null`. Anything else (a `Date`, a plain object in a value position) is a `TypeError`.

### Kind-aware ordering

For hosts that store JavaScript- or JSON-typed values, an opt-in helper orders a mixed column by kind — `null` first, then numbers, then text, then blobs. The order is deliberately SQLite's own storage-class order, with the one extension where SQLite has no opinion: a boolean ranks as its numeric value (`true` 1, `false` 0), the same conversion `json_extract` applies to a JSON `true`/`false` and the same one the binding uses, so flags stored as JSON order with the numbers.

Nothing is registered and no default path changes until you register the rank function yourself:

```js
db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
```

`kinds.rank(value)` returns one number per kind:

| Value                                             | Rank |
| ------------------------------------------------- | ---- |
| `null`, `undefined`                               | 0    |
| `number`, `bigint`, boolean (`true` 1, `false` 0) | 1    |
| `string` (a JSON string, object or array is text) | 2    |
| `Uint8Array`                                      | 3    |

The rank always matches what SQLite actually stored: on a direct JavaScript call `kinds.rank(NaN)` is 1, but through SQL SQLite binds `NaN` as NULL, so `kind_rank(?)` with `NaN` is 0.

Anything else is a `TypeError`, as for every other value the library handles. The recipe orders kinds first and values inside each kind:

```sql
SELECT * FROM events ORDER BY kind_rank(v), v;            -- kinds ascending
SELECT * FROM events ORDER BY kind_rank(v) DESC, v DESC;  -- kinds descending
SELECT * FROM events ORDER BY kind_rank(v), v DESC;       -- kinds ascending, values descending
```

On a column whose values already carry their own storage classes, `ORDER BY v` returns the same rows as the recipe — SQLite orders mixed classes natively. The helper earns its keep where the values live encoded inside JSON or text: extract them first (`ORDER BY kind_rank(json_extract(v, '$')), json_extract(v, '$')`), and in the mixed-direction form above, which a plain `ORDER BY` cannot express in one term. `json_extract` maps a JSON `null` to SQL NULL, a JSON `true`/`false` to 1 and 0, and a JSON object or array to text, so all of them fall on the ranks above.

In a browser worker, register the function in the host's `setup(db)` hook, where the other user-defined functions go.

**Three ways to run the recipe.** They return the same rows, and differ in what each row costs:

- `kind_rank(v)` with `kinds.rank` registered as shown above. When the registered function is `kinds.rank` itself, the call is answered from the stored value's storage class: the value is never read into JavaScript, so the cost is the wasm-to-JavaScript call and nothing else.
- `kind_rank(v)` with your own function that calls `kinds.rank` (a wrapper, or any other callback). Every row's value is read into JavaScript first, which for text means decoding the string, and the result is converted back.
- `sqlite.kinds.sql(expression)`, the same ranking as plain SQL (`(CASE typeof(expression) WHEN 'null' THEN 0 WHEN 'integer' THEN 1 WHEN 'real' THEN 1 WHEN 'text' THEN 2 ELSE 3 END)`). Nothing is registered and nothing crosses into JavaScript: `` `ORDER BY ${sqlite.kinds.sql("v")}, v` ``. The expression is put into the SQL as written, so pass a column or expression you wrote, never a value from outside.

**Cost.** Measured with `node scripts/bench/ordering.mjs` — 5,000 mixed rows (null, numbers, booleans, text), one full sort per sample, 15 interleaved rounds with the leg order rotated every round (Node 26.13.1, linux-x64, AMD Ryzen Threadripper 9970X, pod limit 8 CPU / 16 GiB, idle):

| Leg                                                                    | Median (ms) | p95 (ms) |
| ---------------------------------------------------------------------- | ----------- | -------- |
| JSON column, raw text order (`ORDER BY v`, no helper)                  | 1.276       | 1.506    |
| JSON column, native extraction order (`ORDER BY json_extract(v, '$')`) | 1.972       | 3.126    |
| JSON column, recipe with your own wrapper function                     | 8.256       | 10.042   |
| JSON column, recipe with `kinds.rank` registered directly              | 2.891       | 3.264    |
| JSON column, recipe with `kinds.sql()`                                 | 2.536       | 2.687    |
| Typed column, native (`ORDER BY v`)                                    | 1.473       | 1.783    |
| Typed column, recipe with your own wrapper function                    | 7.287       | 9.020    |
| Typed column, recipe with `kinds.rank` registered directly             | 1.947       | 2.243    |
| Typed column, recipe with `kinds.sql()`                                | 1.795       | 2.617    |

A second run on the same node reproduced the ratios (typed column: native 1.497, wrapper 7.757, registered `kinds.rank` 2.047, `kinds.sql()` 1.840 ms). Against native ordering of the same rows, the wrapper costs about 5x on this dataset (the per-row JavaScript call plus reading and converting the value), the registered `kinds.rank` about 1.3x on a typed column and 1.5x on JSON, and `kinds.sql()` about 1.2x and 1.3x. The raw-text leg shows what a JSON column gets without the helper (and without `json_extract`): a different, lexicographic order. The earlier run of this benchmark (wrapper at 2.4x native, 22.5 ms against 9.1 ms) used the same setup and was most likely taken while the machine was under load, so don't compare milliseconds between the two runs. Where the per-row cost matters, use `kinds.sql()`, or keep `ORDER BY value` on typed columns where SQLite already orders by storage class.

**Indexes.** An index can carry the rank, so the sort reads the index instead of ranking every row:

```sql
CREATE INDEX events_kind ON events (kind_rank(v), v);       -- needs the function registered, and trusted_schema ON
CREATE INDEX events_kind ON events ((CASE typeof(v) WHEN 'null' THEN 0 WHEN 'integer' THEN 1 WHEN 'real' THEN 1 WHEN 'text' THEN 2 ELSE 3 END), v);   -- the kinds.sql("v") text: works with trusted_schema OFF too
```

Ordering by the same expressions (`ORDER BY kind_rank(v), v`, or the `kinds.sql("v")` text followed by `, v`) then plans as a scan of that index with no temporary sort; the mixed-direction form (`..., v DESC`) still needs a temporary sort for its last term. An index on `kind_rank(v)` cannot be used once `PRAGMA trusted_schema = OFF` (SQLite's recommended setting for a database file you didn't write): the function isn't registered with `SQLITE_INNOCUOUS`, so creating the index fails with `unsafe use of kind_rank()`. On a database that already has the index, what happens depends on whether the function is registered on the connection. Registered, setting `trusted_schema = OFF` on a connection that has already read the schema changes nothing until SQLite reloads the schema (another connection creating a table is enough); after that reload every statement on the connection fails with `malformed database schema (<index>) - unsafe use of kind_rank()`, including statements on other tables. Not registered, the same sequence fails nothing extra: statements on other tables and plain reads of the indexed table still run, before and after the reload. The default here is `trusted_schema = ON`, where the index works. A database file with an index on `kind_rank` still opens in a connection that hasn't registered the function, and its other tables can be written. On such a connection a query that orders by `kind_rank(v)` fails at prepare with `no such function: kind_rank`, a read that names the index (`INDEXED BY events_kind`) still works, and only writes to the indexed table fail, with `unknown function: kind_rank()`. For a file other tools open, prefer the `kinds.sql()` form, which uses only built-in functions.

### NUL in TEXT

SQLite stores TEXT byte-length aware, so a string like `a\0b` is a legal, fully-preserved 3-byte value: native `node:sqlite` binds it, stores it, extracts it and matches on it exactly, and so does this library. Both engines agree on every case of the probe (`node scripts/bench/nul-text.mjs`, Node 26.13.1, linux-x64; engines `node:sqlite` built in, `node-sqlite3-wasm` 0.8.61 installed for the run):

| Case                             | `@cldmv/sqlite-wasm` (this build) | `node:sqlite` (native) | `node-sqlite3-wasm` 0.8.61          |
| -------------------------------- | --------------------------------- | ---------------------- | ----------------------------------- |
| bind + select-back of `a\0b`     | `len=3 hex=610062`                | `len=3 hex=610062`     | `len=1 hex=61` — truncated at bind  |
| INSERT / SELECT round-trip       | `len=3 hex=610062`                | `len=3 hex=610062`     | `len=1 hex=61` — truncated          |
| stored bytes via `hex()`         | `610062`                          | `610062`               | `61` — only the first byte stored   |
| `json_extract` over `\u0000`     | `len=3 hex=610062`                | `len=3 hex=610062`     | `len=1 hex=61` — truncated at NUL   |
| `WHERE col = ?` with a NUL param | 1 row                             | 1 row                  | 1 row (see the next row)            |
| `a\0b` vs `a\0c` stay distinct   | 1 row                             | 1 row                  | 2 rows — both bind as `a`, collide  |
| keyed lookup, `TEXT PRIMARY KEY` | 4/4 hits                          | 4/4 hits               | throws — three keys collapse to `k` |
| keyed lookup, indexed column     | 4/4 correct hits                  | 4/4 correct hits       | 2 wrong-row hits — keys collapsed   |
| NUL composed in SQL (`char(0)`)  | `len=3 hex=610062`                | `len=3 hex=610062`     | `len=1 hex=61` — truncated at read  |

node-sqlite3-wasm moves strings through C strings, so it truncates at the first NUL on both the way in (bind) and the way out (column read); the library binds with explicit byte counts, like the native engine. Two consequences worth knowing when a host's keys can contain NULs: distinct values that differ only past the NUL compare equal and overwrite or collide (a `TEXT PRIMARY KEY` insert even throws), and an equality lookup returns whichever row happens to sort first — a silent wrong-row hit, not a miss. If you must use node-sqlite3-wasm, keep NUL-carrying values in BLOBs instead. `hex()` and `length()` report what is stored, so they show the truncation rather than hide it: on the library and native, `length()` on TEXT counts characters up to the first NUL (a correctly stored `a\0b` reads back 1) and `hex()` shows the full stored bytes (`610062`); on node-sqlite3-wasm both show only `61` — the first byte that survived the bind, which is exactly the truncation the table above records.

### Transactions

```js
const transfer = db.transaction((from, to, amount) => {
	db.prepare("UPDATE account SET balance = balance - ? WHERE id = ?").run(amount, from);
	db.prepare("UPDATE account SET balance = balance + ? WHERE id = ?").run(amount, to);
});

transfer(1, 2, 50); // BEGIN, run, COMMIT; ROLLBACK if it throws
transfer.immediate(1, 2, 50); // BEGIN IMMEDIATE
```

The wrapper commits when the callback returns and rolls back (and rethrows) when it throws. Called while a transaction is already open, it uses a savepoint, so a nested failure undoes only its own part. `.deferred(...)`, `.immediate(...)` and `.exclusive(...)` pick the `BEGIN` mode; calling the wrapper directly is `BEGIN` (deferred). The callback must be synchronous: one that returns a promise is rolled back and throws.

### Errors

Every failure SQLite reports is a `sqlite.error` (alias `sqlite.err`):

```js
try {
	db.prepare("INSERT INTO note (id, body) VALUES (1, 'x')").run();
} catch (thrown) {
	if (thrown instanceof sqlite.error) {
		thrown.code; // "SQLITE_CONSTRAINT_PRIMARYKEY"
		thrown.number; // 1555, the extended result code
		thrown.sql; // the statement, when the failure came from one
	}
}
```

A `SQLITE_BUSY` from the Node owner lock (another process has the database open) also names the holder: `thrown.owner` is `{ pid, hostname, started }` (when it was taken) and `thrown.folder` is the lock folder, so a tool that checks whether a database is in use can say who has it. With `lock: "db"` the error carries `owner` only (the row in the database), and `folder` is `undefined`.

```js
try {
	await sqlite.open("app.db", { timeout: 0 });
} catch (thrown) {
	if (thrown.code === "SQLITE_BUSY" && thrown.owner)
		console.log(`held by pid ${thrown.owner.pid} on ${thrown.owner.hostname} since ${thrown.owner.started}`);
}
```

Argument mistakes are plain `TypeError`s and `RangeError`s. `sqlite.error` is one class across every entry, so an error thrown through `@cldmv/sqlite-wasm/worker` (where it is also `client.error`) or the Drizzle driver is an `instanceof sqlite.error` too.

### ALTER TABLE and a column named `rowid`

SQLite 3.54 refuses `ALTER TABLE t ADD COLUMN rowid INTEGER` (and the same for `oid` and `_rowid_`) with `cannot add rowid alias: rowid`, and likewise refuses to drop a column of that name or rename one to or from it, on any table that has a hidden rowid. Earlier SQLite versions accepted the statement, so code written against `node:sqlite` 3.53 or older can fail here. The check is SQLite's own, not something this package adds. To get a column named `rowid` that shadows the hidden one, declare it in `CREATE TABLE` (`create table t(a, rowid integer)`); `_rowid_` still reaches the hidden rowid. A `WITHOUT ROWID` table has no hidden rowid and is not affected.

### Aliases

| Name                                               | Alias        |
| -------------------------------------------------- | ------------ |
| `db.execute`                                       | `db.exec`    |
| `db.prepare`                                       | `db.prep`    |
| `db.transaction`                                   | `db.tx`      |
| `db.fn.aggregate`                                  | `db.fn.agg`  |
| `db.checkpoint`                                    | `db.ckpt`    |
| `statement.iterate` (also `statement.raw.iterate`) | `iter`       |
| `statement.columns`                                | `cols`       |
| `sqlite.error`                                     | `sqlite.err` |

## Storage and journal modes

### Storage

| `storage`          | Where                                      | Notes                                                                                                                                                                                        |
| ------------------ | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"fs"`             | Real files, through synchronous `fs` calls | Node. `fsync` on the file; the directory is synced the way SQLite's own unix VFS does it — with a created journal's first sync, and on a delete only when SQLite asks (`synchronous=EXTRA`). |
| `"opfs"`           | The origin private file system             | Dedicated browser workers only. No COOP/COEP headers needed.                                                                                                                                 |
| `"memory"`         | A growable buffer per file name            | Any environment. The data lives for the process, so reopening the same name finds it again.                                                                                                  |
| `"auto"` (default) | `fs` in Node, `opfs` in a dedicated worker | Throws on a browser main thread, in shared workers and in service workers.                                                                                                                   |

The OPFS driver gets its synchronous handles before SQLite needs them: `open()` takes the database's Web Lock and opens handles for the database, its `-journal` and its `-wal`, and `attach()` does the same for the extra file. Temp files live in memory (`SQLITE_TEMP_STORE=3`). A second tab opening the same database waits up to `timeout` for the first to let go and then fails with `SQLITE_BUSY`; `timeout: 0` fails at once.

### Journal modes

```js
await sqlite.open("app.sqlite3", { journal: "wal", sync: "normal" }); // the defaults
```

| `journal`         | Behavior                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"wal"` (default) | Write-ahead log with `PRAGMA locking_mode = EXCLUSIVE` and `synchronous = NORMAL`.                                                                                                               |
| `"truncate"`      | Rollback journal that is truncated instead of deleted at the end of each transaction. The faster rollback mode on OPFS, since it avoids creating and deleting the journal file for every commit. |
| `"delete"`        | Rollback journal that is deleted at the end of each transaction.                                                                                                                                 |

WAL is the default because it is faster for most workloads and keeps readers out of the writer's way. SQLite normally needs a shared-memory index (`-shm`) for WAL, and there is no shared memory between wasm instances, processes or tabs. Exclusive locking mode makes SQLite keep that index in heap memory instead, which fits the model here: one connection owns a database and everything else goes through it. The consequence is that no other connection can use a WAL database while it is open here. Rollback modes switch back to normal locking, so locks are released between transactions.

The files stay standard SQLite. A clean `close()` checkpoints the WAL and removes the `-wal` file, after which native SQLite and `node:sqlite` open the database as usual. A file left in WAL mode (for example after a crash) opens here and recovers.

Use `sync: "full"` if every commit has to be synced.

## Locking

One process owns a database at a time. Several processes (or tabs) writing the same file at once is not supported; the lock keeps them out. Several connections to one database in one thread work in the rollback journal modes; more than that is tracked in [#110](https://github.com/CLDMV/lib-sqlite-wasm/issues/110).

### Node

Node has no `fcntl` locks, so opening a database takes an owner lock that lives outside the database file. A second process that opens the same database waits up to `timeout` milliseconds and then fails with `SQLITE_BUSY`. A lock whose process is gone (same host) is stale and is taken over. The `lock` option picks where it lives:

| `lock`               | Where                                                                   | Keeps two processes from writing at once?                                                                                                                                                                                            |
| -------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"beside"` (default) | A `<db>.lock/` folder next to the database                              | Yes. Also across machines on a shared folder, though a crashed remote owner's lock is removed by hand.                                                                                                                               |
| `"temp"`             | `<os.tmpdir()>/cldmv-sqlite-locks-<uid>/<sha256 of the real path>/`     | Yes, for one user on one machine. The folder is private to the user (mode 0700); opening refuses it if it is a symlink, owned by someone else, or writable by others. Other users, and a different `TMPDIR`, do not see these locks. |
| a folder path        | `<folder>/<sha256 of the real path>/`                                   | Yes, for every process that uses the same folder.                                                                                                                                                                                    |
| `"db"`               | A row in a `_cldmv_lock` table inside the database (pid, host, started) | Detects, does not prevent. Opening refuses with `SQLITE_BUSY` if the row names a live process on this host, but two processes opening in the same instant can both get through. A read-only open only checks and never writes.       |

`"beside"` falls back to `"temp"` only when nothing can be created in the database's folder (a read-only database in a folder you cannot write) and no lock is in the way, so read-only databases in read-only folders still open, protected. The folder kinds hash the file's real path, so two paths to one file (a symlink, `..`) share one lock, and `"temp"` and folder locks also take a lock named after the file's inode, so a database whose folder is renamed while it is open stays protected. Renaming a folder under an open database is covered in [DESIGN.md](docs/DESIGN.md#renaming-a-folder-under-an-open-database); on Linux the `"beside"` lock folder is removed where it moved to on close, elsewhere it is left and taken over as stale by the next open. `db.info.lock` reports what is in effect.

The lock is a directory rather than a file for four reasons: it appears by renaming a prepared directory into place, which is atomic on every filesystem, including NFS where exclusive file creation (`O_CREAT | O_EXCL`) has known caveats; a directory is inert — nothing clobbers it the way a stray save or shell redirect clobbers a file; the holder's identity inside (`owner.json`: pid, hostname, started) makes a crashed holder recoverable instead of a permanent lockout and makes the lock readable by a human; and a nested `reap` directory serializes stale takeovers, so two takers cannot both remove the same lock. The lock costs about 0.12 ms per open+close cycle (`scripts/bench/open-close.mjs` measures it) — the price of the one-writer-per-file arbitration Node otherwise has no way to express.

A lock that is there is read before anything else is decided: one in use, also one taken on another machine, fails the open with `SQLITE_BUSY` whether or not the folder can be written. A lock that can't be put in place or cleared because a rename is refused (on Windows, while another program has the file open) is busy too: the asynchronous open keeps trying for its timeout. So a read-only copy of a database that still carries another machine's lock is busy; if nobody there has the copy open, `lock: "temp"` gets past it, and the message says so. A leftover in a folder you can't write doesn't stand in the way of `"temp"`. A lock that can't be judged counts as in use: if the owner record can't be read (no permission, an I/O error), the open fails with `SQLITE_BUSY` instead of taking the lock over, and a dead lock that is there but can't be removed in a folder you can write fails the same way. Something other than a folder at the lock's path, a symbolic link included, fails the open with `SQLITE_CANTOPEN` and is left as it is. On Windows a file that another tool creates there in the instant between that check and the lock being put in place is still replaced. In those two cases the message names the reason and says what to do: check that nobody has the database open, then open it once as the lock's owner, or remove the lock folder. A lock whose record is missing or isn't valid is a leftover and is taken over.

The journal, WAL and super-journal beside a database are created with 0644 when the database is readable by its group and by everyone, otherwise 0600, less the umask as usual, and they are never opened through a symbolic link. One left by an earlier run is narrowed to that mode, never widened. Their owner and group are never changed.

Not supported: a database that other users may write, in a folder they may not (a rare shared-folder setup). The user who can't write the folder, opening first, takes a temporary lock, and the next user can't see it.

Containers that share a database but have different host names count as different machines: a lock left by a container that crashed stays busy until it is removed by hand.

On Windows, renaming onto a lock folder is refused as "access denied" rather than "exists"; the tests imitate that answer, and CI also runs the lock tests on a Windows runner.

Native SQLite does not know about these locks. Opening the same file with native SQLite while this library has it open is not supported; opening it before or after is.

### Browsers

The browser always uses the real lock: a Web Lock per database plus the browsers' own exclusive sync access handles. The `lock` option is ignored. `db.info.lock` is `"web"`.

## Browser: worker and host

The worker pair is one file on each side.

```js
// db-worker.mjs
import host from "@cldmv/sqlite-wasm/host";

host.listen(self, {
	// Optional. Runs after each open with the full synchronous API.
	setup(db) {
		db.fn.scalar("slug", (text) => text.toLowerCase().replaceAll(" ", "-"), { deterministic: true });
	}
});
```

```js
// page
import client from "@cldmv/sqlite-wasm/worker";

const db = await client.connect(new URL("./db-worker.mjs", import.meta.url), "app.sqlite3", {
	journal: "wal"
});
```

`client.connect(target, path, options?)` takes a worker script URL (a module worker is started, and terminated on `close()`), or a `Worker` or `MessagePort` that already runs the host. The options are `sqlite.open()`'s except that `storage` is `"opfs"` (the default) or `"memory"` and there is no `lock`; `share` is covered [below](#multi-tab-sharing).

`host.listen(scope, options?)` takes:

| Option      | Description                                                                                                                                                                                                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wasm`      | Where `sqlite3.wasm` comes from: a URL, bytes, a `Response` or a compiled module. By default the package's own file next to the bundle. Bundlers that understand `new URL("./sqlite3.wasm", import.meta.url)` (Vite, webpack, Parcel) emit it as an asset; otherwise pass its URL. |
| `setup(db)` | Runs after each open with the synchronous `database`. Register functions and collations here, since they run in the worker. A throw fails the open.                                                                                                                                |
| `root`      | The OPFS directory databases live in; `navigator.storage.getDirectory()` by default. One you pass that rejects fails the open with its own error.                                                                                                                                  |
| `locks`     | The Web Locks manager; `navigator.locks` by default. `null` relies on the exclusive sync handles alone.                                                                                                                                                                            |
| `wait`      | Milliseconds to wait for another tab to close the database, for opens that don't pass their own `wait`; defaults to `timeout`.                                                                                                                                                     |

The client has the same surface as the synchronous API, with every call returning a promise: `prepare`/`prep`, `execute`/`exec`, `pragma`, `transaction`/`tx`, `attach`, `detach`, `backup`, `vacuum`, `serialize`, `checkpoint`/`ckpt`, `close`, and `info` (`path`, `storage`, `lock`, `open`, `transaction`). Statements have `run`, `get`, `all`, `iterate` (async iterators), `raw`, `pluck`, `expand`, `bind`, `columns` and `close`.

A few things differ:

- `db.fn.*` throws on the client. Register functions in the host's `setup(db)`.
- A `transaction()` callback receives `tx`, whose `prepare`, `execute` and `pragma` join the transaction. Calls made without awaiting in between go out as one batch, and a callback that never awaits mid-way costs a single message. A transaction started inside another becomes a savepoint, so a failure there undoes only the savepoint.
- Calls made in the same tick travel as one message, and the host runs neighbouring independent statements inside one transaction so they share a single OPFS commit. Every call still gets its own result or error.
- `db.backup(target, { schema, storage }?)` writes into the worker's storage unless `storage` says otherwise, `db.vacuum(target, { schema, storage }?)` does the same for a compacted copy (and is the way to run `VACUUM INTO` on OPFS, where the bare statement fails with `SQLITE_CANTOPEN`), and `db.serialize()` transfers the bytes from the worker.
- `db.proxy(sql, params, method)` is a Drizzle `sqlite-proxy` callback over the connection, the same as the synchronous database's `db.proxy`.

Using a database from the main thread only for tests or scratch work is fine with `storage: "memory"`, since OPFS is not available there.

## Multi-tab sharing

Several tabs of the same origin can use one OPFS database at once. One tab owns it and the others go through that tab; ownership moves on its own when the owner closes or its worker ends.

```js
const db = await client.connect(new URL("./db-worker.mjs", import.meta.url), "app.sqlite3", { share: true });

db.info.leader; // true if this tab's worker holds the database
const stop = db.info.watch((leader) => console.log("leader:", leader));
```

How it works: every tab that connects asks for the Web Lock `sqlite:<path>:leader` and waits. The holder is the leader, and its dedicated worker opens the database. The other tabs are followers: they send requests to the leader over a `BroadcastChannel` named `sqlite:<path>`, and the leader runs them in its worker and broadcasts the answers. The browser releases the lock when the leader's tab dies, and the next waiting tab becomes the leader with no stale state. The API is the same in every tab; `db.info.leader` and `db.info.watch(listener)` (which returns a function that stops it) are the only differences.

Guarantees:

- Requests from one tab run in the order that tab sent them. Between tabs the order is whatever order they reach the leader.
- A transaction from any tab runs alone. While one tab's transaction is open, other tabs' requests wait for it. If that tab goes away mid-transaction, the leader rolls it back.
- Reads are retried against the new leader after a handover. A write the old leader never started is retried too. A write whose outcome is unknown, because the old leader began it and then went away, fails with `SQLITE_BUSY` ("the leader changed") rather than running twice. A transaction that began under the old leader is rolled back and its remaining calls reject with `SQLITE_BUSY`.
- A leader whose worker ends while its tab stays open (the browser killed it, it was terminated, or it threw an uncaught error, after which it is terminated) hands over the same way as if the tab had closed; see [a leader's worker ends](#when-a-leaders-worker-ends).
- A leader that closes keeps serving until its own earlier calls and any open follower transaction are done, then closes the database and releases the lock. Requests it did not pass on are resent to the next leader.

Caveats:

- Connection state lives in the leader's worker and does not move at a handover: attached databases, `PRAGMA` settings and functions registered outside the host's `setup` hook are gone in the new leader. Put anything you need to persist in `setup(db)`.
- Every tab must connect with the same path string, since the lock and channel names are derived from it.
- `share: true` needs the worker script's URL (not an existing `Worker` or `MessagePort`), because each tab that becomes the leader starts its own worker. It also needs Web Locks, `BroadcastChannel` and `Worker`, so it only works in a browser page.
- Sharing is between tabs of one origin. Sharing across origins, or with a service worker, is not supported.

### When a leader's worker ends

The leader's worker takes a Web Lock (`sqlite:<path>:worker:<id>`) when it starts and never lets it go, and the leader tab waits for that same lock. The browser releases a lock when its owner ends, however it ends, so the lock being granted to the tab means the worker is gone. An uncaught error in the worker counts as well: the tab terminates the worker and handles it the same way.

The tab then steps down as if it had closed:

- Writes its worker had already started reject with `SQLITE_BUSY` ("the leader changed"), since their outcome is unknown. A transaction that was open fails as rolled back.
- Reads and calls the worker had not started are resent through the new leader, and so are followers' requests.
- `db.info.leader` flips to `false` and `watch` listeners fire. The tab releases the leader lock and joins again as a follower under a new tab id, so the other tabs see a new leader even if this tab is elected again.
- If another tab is waiting, it becomes the leader and starts its own worker. If none is, this tab is elected again and starts a new worker, and `info.leader` goes back to `true`.

A worker that ends before the database is open fails the `connect()` with `SQLITE_CANTOPEN`. Connection state does not survive this either: see the first caveat above.

## Drizzle

`@cldmv/sqlite-wasm/drizzle` wraps a database for [Drizzle ORM](https://orm.drizzle.team). It needs `drizzle-orm` as a peer: `^0.45.0`, or `^1.0.0-rc.1` for drizzle-orm 1.0 (its release candidates included). The wrapper picks the line at runtime from the installed `drizzle-orm`, and its types resolve against the installed line too. The examples below use 0.45's `schema` option; see [drizzle-orm 1.0](#drizzle-orm-10) for what changes.

### Synchronous (Node, or inside a worker)

```js
import sqlite from "@cldmv/sqlite-wasm";
import { drizzle, migrate } from "@cldmv/sqlite-wasm/drizzle";
import * as schema from "./schema.js";

const db = drizzle(await sqlite.open("app.sqlite3"), { schema });

db.select().from(schema.note).all();
db.transaction((tx) => {
	tx.insert(schema.note).values({ body: "hello" }).run();
});
```

This goes through Drizzle's own better-sqlite3 session, so the query API is the one Drizzle documents for better-sqlite3: `.all()`, `.get()`, `.run()`, `.values()` and `db.transaction()` are synchronous. You do not need the native `better-sqlite3` package.

### Asynchronous sessions with `db.proxy`

Both a synchronous database and a worker client have `db.proxy(sql, params, method)`, the callback of drizzle-orm 0.45's `sqlite-proxy` driver. drizzle-orm 1.0's `sqlite-proxy` takes separate `get`, `all` and `run` executors instead of one callback, so on 1.0 use `drizzle(database)` or `drizzle(client)` from `@cldmv/sqlite-wasm/drizzle`. It resolves `{ rows }`: positional arrays for `all` and `values`, one positional row (or `null`) for `get`, and `[]` for `run`. SQLite failures reject with `sqlite.error`; binding and usage errors reject with `TypeError` or `RangeError`, as on the client. To get an asynchronous Drizzle database in Node, hand it to Drizzle's own `sqlite-proxy` driver:

```js
import sqlite from "@cldmv/sqlite-wasm";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema.js";

const db = drizzle((await sqlite.open("app.sqlite3")).proxy, { schema });

await db.select().from(schema.note);
```

This runs without the batch and transaction wiring of the wrapper below; `drizzle(database)` from `@cldmv/sqlite-wasm/drizzle` stays synchronous.

A database is one connection, and Drizzle's `transaction()` over `sqlite-proxy` sends `BEGIN`, the statements and `COMMIT` as separate awaited calls. Any other query on the same `db` that runs in between lands inside that transaction, and a second concurrent `transaction()` fails with "cannot start a transaction within a transaction". Run whole transactions one at a time. `orm.batch()` is not available through `drizzle(db.proxy)`; use `drizzle(database)` from `@cldmv/sqlite-wasm/drizzle` for a synchronous session with transactions that cannot interleave.

A synchronous database also has `db.proxy.sync(sql, params, method)`, which is the same call without the promise. It returns `{ rows }` directly, shaped exactly as `await db.proxy(...)` shapes them, and a failing statement throws from the call itself, before it returns. That is what a caller needs to run `BEGIN`, its statements and `COMMIT` as one synchronous block: a statement that fails throws before the next one runs, inside the open transaction, so a `catch` can roll it back. A worker client has no `sync`; it is only on the synchronous database.

```js
import sqlite from "@cldmv/sqlite-wasm";

const db = await sqlite.open(":memory:");
db.execute("create table note (id integer primary key, body text)");

db.proxy.sync("begin", [], "run");
try {
	db.proxy.sync("insert into note (id, body) values (?, ?)", [1, "hello"], "run");
	db.proxy.sync("insert into note (id, body) values (?, ?)", [1, "again"], "run"); // throws: UNIQUE constraint failed
	db.proxy.sync("commit", [], "run");
} catch (error) {
	db.proxy.sync("rollback", [], "run");
	throw error;
}

const { rows } = db.proxy.sync("select id, body from note", [], "all");
```

### Asynchronous (browser main thread)

```js
import client from "@cldmv/sqlite-wasm/worker";
import { drizzle } from "@cldmv/sqlite-wasm/drizzle";
import * as schema from "./schema.js";

const db = drizzle(await client.connect(new URL("./db-worker.mjs", import.meta.url), "app.sqlite3"), { schema });

await db.select().from(schema.note);
await db.query.note.findMany();
await db.transaction(async (tx) => {
	await tx.insert(schema.note).values({ body: "hello" });
});
await db.batch([db.insert(schema.note).values({ body: "a" }), db.insert(schema.note).values({ body: "b" })]);
```

A worker client goes through Drizzle's `sqlite-proxy` session. Transactions run through the client's own transaction queue, so concurrent ones do not interleave their `BEGIN` and `COMMIT`, and `db.batch()` runs its queries in one transaction in the worker.

`drizzle(db, config?)` takes `schema` (enables `db.query.*`), `logger` (`true` or a Drizzle logger) and `casing` (`"snake_case"` or `"camelCase"`) on drizzle-orm 0.45, and `relations` and `logger` on 1.0. Drizzle's `cache` option is not supported. The original database or client is on `db.$client`.

### drizzle-orm 1.0

drizzle-orm 1.0 replaced `schema` with `relations` from `defineRelations()` and dropped `casing` (it is set on the tables now). Passing either to the wrapper on 1.0 throws a `TypeError` rather than being ignored:

```js
import sqlite from "@cldmv/sqlite-wasm";
import { drizzle } from "@cldmv/sqlite-wasm/drizzle";
import { defineRelations } from "drizzle-orm";
import * as schema from "./schema.js";

const relations = defineRelations(schema, (r) => ({ note: { author: r.one.user({ from: r.note.authorId, to: r.user.id }) } }));
const db = drizzle(await sqlite.open("app.sqlite3"), { relations });

await db.query.note.findMany({ with: { author: true } });
```

Everything else works as on 0.45: the synchronous better-sqlite3 session, the worker client with its queued transactions and `db.batch()`, `migrate()` and `bytes()`. On 1.0, `run()` through a worker client resolves `{ changes, lastInsertRowid }`, as it does on the synchronous database.

### Migrations

Drizzle's own `migrate()` from `drizzle-orm/better-sqlite3/migrator` works on the synchronous result. It reads a folder, so it is for Node and workers with a file system. For migrations bundled as data (`{ journal, migrations }`, the shape drizzle-kit writes for its bundled drivers), use the `migrate()` from this package. It works for both kinds of database, so it serves the browser too:

```js
import { migrate } from "@cldmv/sqlite-wasm/drizzle";
import journal from "./drizzle/meta/_journal.json" with { type: "json" };
import m0000 from "./drizzle/0000_init.sql?raw"; // bundler-specific: any way of getting the SQL as a string

migrate(db, { journal, migrations: { m0000 } }); // synchronous database
await migrate(db, { journal, migrations: { m0000 } }); // worker client
```

Migrations are keyed `m0000`, `m0001`, and so on, matching the journal's `idx`. They run in one transaction.

drizzle-kit 1.0 writes one folder per migration and no journal. Pass those as `{ migrations }` with no `journal`, keyed by folder name (`20250101120000_init`); they apply in key order, and the timestamp at the start of each key is the migration's time. Both shapes work on both drizzle-orm lines.

### Binary columns: `bytes()`

`bytes()` is a blob column whose value is a plain `Uint8Array`. It never uses `Buffer`, so it works in browsers with no polyfill, and the same schema works in Node:

```js
import { bytes } from "@cldmv/sqlite-wasm/drizzle";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";

export const files = sqliteTable("files", {
	id: integer("id").primaryKey(),
	data: bytes("data").notNull()
});
```

It stores a `blob`, so drizzle-kit generates the same column as `blob("data")` would.

### Browser caveat: Drizzle's `blob()` needs a `Buffer`

Prefer `bytes()` for binary data. Drizzle's own `blob` column types call the global `Buffer`: always in `buffer` mode, and when writing in `json` and `bigint` modes. Browsers do not have `Buffer` and Drizzle does not provide it. An app that uses those columns in a browser adds the [`buffer`](https://www.npmjs.com/package/buffer) package and installs it as a global before any query runs:

```js
import { Buffer } from "buffer";

globalThis.Buffer = Buffer;
```

Install this wherever Drizzle runs: the page for the async client, and the worker too if you use Drizzle there.

## What is compiled in

SQLite 3.54.1, built from SQLite's source archive with wasi-sdk 34 and optimized with binaryen. The amalgamation is generated from the archive by SQLite's own scripts (`make sqlite3.c`), with `SQLITE_ENABLE_UPDATE_DELETE_LIMIT` set so the generated parser accepts it. The build includes:

- FTS3, FTS4 (built together with FTS3) and FTS5, with `FTS3_PARENTHESIS`
- R\*Tree and Geopoly
- JSON functions (built in)
- the `dbstat` virtual table
- math functions
- `percentile` functions
- column metadata (`stmt.columns()` reports `table`, `column` and `database`)
- `UPDATE ... ORDER BY ... LIMIT` and `DELETE ... ORDER BY ... LIMIT` (`SQLITE_ENABLE_UPDATE_DELETE_LIMIT`), which Drizzle's `update()` and `delete()` builders use for `.orderBy()` and `.limit()`
- STAT4 query-planner statistics

Defaults:

- foreign keys on, `DQS=0` (double-quoted strings are identifiers only; use single quotes for text), `LIKE` does not match BLOBs
- temp tables and indices in memory (`TEMP_STORE=3`), `synchronous=NORMAL` in WAL mode
- single-threaded build (`THREADSAFE=0`)

Left out: loadable extensions, UTF-16 APIs, shared cache, deprecated interfaces, the progress callback, TCL variables and `sqlite3_get_table`. `localtime` is UTC, because wasi-libc has no time zone database.

All connections in a process share one module instance, which is what lets `ATTACH` and `backup()` work between them.

## Requirements

- Node.js `>=18.0.0` at runtime (`engines`), which covers [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) on Android. That is the floor for `import`: the CommonJS entry relies on `require(esm)`, which needs `^20.19.0` or `>=22.13.0`, so on Node 18 load the package with `import()`. Node 18 has no global `crypto`, so the Node entry takes its random bytes from `node:crypto`. WebAssembly has to be available: it is on Android's nodejs-mobile, but not on iOS, where the JIT-less V8 has none. `npm run test:node18` loads the built `dist/` on Node 18 (see Development).
- Working on this repository needs Node.js `>=22.22.0` (`devEngines`).
- Browsers: a dedicated worker with OPFS sync access handles for persistent storage, and WebAssembly. Multi-tab sharing also needs Web Locks and `BroadcastChannel`. A browser may have OPFS and refuse it, as some do in private windows: opening then fails with `SQLITE_CANTOPEN` and a message that says the browser refused it, with the browser's error in it; `storage: "memory"` works without OPFS. CI runs the browser tests in Chromium, Firefox and WebKit (Playwright's build).

## Development

The source is TypeScript (`src/**/*.mts`) and the package ships built `dist/`. The wasm is built from source by `npm run build` (`scripts/build-js.mjs`, then `scripts/build-wasm.mjs`), which downloads pinned versions of SQLite's source archive, wasi-sdk and binaryen into `.cache/toolchains/` (override with `SQLITE_WASM_TOOLCHAIN_DIR`). The pins and hashes are in `sqlite.version.json`, and `npm run sqlite:bump` updates the SQLite pin. Generating the amalgamation needs `make` and a C compiler (`cc`, or `$CC`) on the build machine, which Linux and macOS have; nothing else, since the archive carries its own Tcl interpreter. The built `dist/sqlite3.wasm` is what gets published, so consumers need none of this.

To run from `src/` without building, resolve the `sqlite-wasm-dev` export condition, which points every entry at its `.mts` source:

```sh
node --conditions=sqlite-wasm-dev app.mts
```

(The wasm itself still has to be built once.)

Useful scripts: `npm run build`, `npm test` (Node tests, the CommonJS tests and the same tests against `dist/`), `npm run test:browser` (in Chromium, or in the browser `TEST_BROWSER` names, `firefox` or `webkit`; run `npx playwright install` once first), `npm run test:node18` (the built package on Node 18, fetched with `npx`), `npm run coverage`, `npm run lint`, `npm run format`, `npm run types:check`.

### Running the full-filesystem test

`tests/vfs/fs-enospc.test.vitest.mjs` fills a real tmpfs and checks that a refused commit is `SQLITE_FULL`, that the database is still consistent afterwards, and that it can be written again once space is freed. Mounting a tmpfs needs a user and mount namespace (`unshare -Urm`), so the test skips itself where those aren't available (most CI runners and containers that block `unshare`) and runs where they are. On a machine that allows unprivileged user namespaces, `npm test` runs it as it is. In a `k3s-test` pod, ask for the namespace: `k3s-test --userns -- 'npm ci && npm run build && node tests/run-vitest.mjs tests/vfs/fs-enospc'`, or `--userns` on the full gate.

[![CodeFactor]][codefactor_url] [![OpenSSF Scorecard]][ossf_scorecard_url] [![npms.io score]][npms_url] [![npm unpacked size]][npm_size_url] [![Repo size]][repo_size_url]

## License

[![GitHub license]][github_license_url] [![npm license]][npm_license_url]

[Apache-2.0](LICENSE) © Shinrai / CLDMV

[npm version]: https://img.shields.io/npm/v/%40cldmv%2Fsqlite-wasm.svg?style=for-the-badge&logo=npm&logoColor=white&labelColor=CB3837
[npm_version_url]: https://www.npmjs.com/package/@cldmv/sqlite-wasm
[last commit]: https://img.shields.io/github/last-commit/CLDMV/lib-sqlite-wasm?style=for-the-badge&logo=github&logoColor=white&labelColor=181717
[last_commit_url]: https://github.com/CLDMV/lib-sqlite-wasm/commits
[npm last update]: https://img.shields.io/npm/last-update/%40cldmv%2Fsqlite-wasm?style=for-the-badge&logo=npm&logoColor=white&labelColor=CB3837
[npm_last_update_url]: https://www.npmjs.com/package/@cldmv/sqlite-wasm
[codefactor]: https://img.shields.io/codefactor/grade/github/CLDMV/lib-sqlite-wasm?style=for-the-badge&logo=codefactor&logoColor=white&labelColor=F44A6A
[codefactor_url]: https://www.codefactor.io/repository/github/cldmv/lib-sqlite-wasm
[openssf scorecard]: https://img.shields.io/ossf-scorecard/github.com/CLDMV/lib-sqlite-wasm?style=for-the-badge&label=OpenSSF%20Scorecard
[ossf_scorecard_url]: https://scorecard.dev/viewer/?uri=github.com/CLDMV/lib-sqlite-wasm
[npms.io score]: https://img.shields.io/npms-io/final-score/%40cldmv%2Fsqlite-wasm?style=for-the-badge&logo=npms&logoColor=white&labelColor=0B5D57
[npms_url]: https://npms.io/search?q=%40cldmv%2Fsqlite-wasm
[npm downloads]: https://img.shields.io/npm/dm/%40cldmv%2Fsqlite-wasm.svg?style=for-the-badge&logo=npm&logoColor=white&labelColor=CB3837
[npm_downloads_url]: https://www.npmjs.com/package/@cldmv/sqlite-wasm
[github downloads]: https://img.shields.io/github/downloads/CLDMV/lib-sqlite-wasm/total?style=for-the-badge&logo=github&logoColor=white&labelColor=181717
[github_downloads_url]: https://github.com/CLDMV/lib-sqlite-wasm/releases
[npm unpacked size]: https://img.shields.io/npm/unpacked-size/%40cldmv%2Fsqlite-wasm.svg?style=for-the-badge&logo=npm&logoColor=white&labelColor=CB3837
[npm_size_url]: https://www.npmjs.com/package/@cldmv/sqlite-wasm
[repo size]: https://img.shields.io/github/repo-size/CLDMV/lib-sqlite-wasm?style=for-the-badge&logo=github&logoColor=white&labelColor=181717
[repo_size_url]: https://github.com/CLDMV/lib-sqlite-wasm
[github license]: https://img.shields.io/github/license/CLDMV/lib-sqlite-wasm.svg?style=for-the-badge&logo=github&logoColor=white&labelColor=181717
[github_license_url]: https://github.com/CLDMV/lib-sqlite-wasm/blob/HEAD/LICENSE
[npm license]: https://img.shields.io/npm/l/%40cldmv%2Fsqlite-wasm.svg?style=for-the-badge&logo=npm&logoColor=white&labelColor=CB3837
[npm_license_url]: https://www.npmjs.com/package/@cldmv/sqlite-wasm
[coverage]: https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FCLDMV%2Flib-sqlite-wasm%2Fbadges%2Fcoverage.json&style=for-the-badge&logo=vitest&logoColor=white
[coverage_url]: https://github.com/CLDMV/lib-sqlite-wasm/blob/badges/coverage.json
[contributors]: https://img.shields.io/github/contributors/CLDMV/lib-sqlite-wasm.svg?style=for-the-badge&logo=github&logoColor=white&labelColor=181717
[contributors_url]: https://github.com/CLDMV/lib-sqlite-wasm/graphs/contributors
[sponsor shinrai]: https://img.shields.io/github/sponsors/shinrai?style=for-the-badge&logo=githubsponsors&logoColor=white&labelColor=EA4AAA&label=Sponsor
[sponsor_url]: https://github.com/sponsors/shinrai
