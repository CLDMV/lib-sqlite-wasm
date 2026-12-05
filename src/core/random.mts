/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/core/random.mts
 *	@Date: 2026-11-25T01:18:15-08:00 (1795598295)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:13-08:00 (1795642213)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Random bytes for the wasm module (SQLite's randomness and libc's `random_get`): the global
 * `crypto.getRandomValues()` where there is one, and Node's own `randomFillSync` where there isn't. Node 18 (what
 * nodejs-mobile runs) has no global `crypto` unless started with `--experimental-global-webcrypto`; browsers and
 * Node 19 and later always do.
 */
/** Where random bytes come from when there is no global `crypto`; the Node entry sets it. */
let fallback: ((target: Uint8Array) => void) | undefined;

/** Sets the random source used when there is no global `crypto` (`undefined` removes it) and returns the previous one. */
export function provideRandom(next: ((target: Uint8Array) => void) | undefined): ((target: Uint8Array) => void) | undefined {
	const previous = fallback;
	fallback = next;
	return previous;
}

/** Fills `target` with cryptographically strong random bytes. */
export function fillRandom(target: Uint8Array): void {
	const web = (globalThis as { crypto?: { getRandomValues(target: Uint8Array): unknown } }).crypto;
	if (web !== undefined) web.getRandomValues(target);
	else if (fallback !== undefined) fallback(target);
	else throw new Error("sqlite-wasm: this runtime has no global crypto.getRandomValues() to take random bytes from");
}
