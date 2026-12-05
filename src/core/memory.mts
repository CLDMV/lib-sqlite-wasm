/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/core/memory.mts
 *	@Date: 2026-11-25T01:18:15-08:00 (1795598295)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:12-08:00 (1795642212)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Access to the module's linear memory: fresh views, C strings and allocation.
 *
 * Views are created on every call because `memory.grow()` (any malloc can trigger it) detaches the old ArrayBuffer.
 * Strings are UTF-8 in both directions.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Longest text allocCString sizes worst-case; longer text encodes first so a large bind cannot permanently grow wasm memory by the worst-case factor. */
const CSTRING_WORST_CASE_MAX = 256;

/** The allocator exports every module provides. */
export interface Allocator {
	malloc(size: number): number;
	free(pointer: number): void;
}

/** A zero-terminated UTF-8 string copied into wasm memory. */
export interface CString {
	/** Address of the first byte. */
	pointer: number;
	/** Length in bytes, without the terminating NUL. */
	length: number;
}

/** Reads and writes the module's linear memory. */
export class WasmMemory {
	readonly #memory: WebAssembly.Memory;
	readonly #allocator: Allocator;

	constructor(memory: WebAssembly.Memory, allocator: Allocator) {
		this.#memory = memory;
		this.#allocator = allocator;
	}

	#bytes: Uint8Array<ArrayBuffer> | undefined;

	/** A byte view over all of memory, valid until the next allocation. */
	bytes(): Uint8Array<ArrayBuffer> {
		// Growing the memory detaches its ArrayBuffer and replaces it, which the identity check catches.
		if (this.#bytes?.buffer !== this.#memory.buffer) this.#bytes = new Uint8Array(this.#memory.buffer);
		return this.#bytes;
	}

	/** A DataView over all of memory, valid until the next allocation. */
	view(): DataView {
		return new DataView(this.#memory.buffer);
	}

	/** Decodes `length` bytes of UTF-8 at `pointer`. */
	readUtf8(pointer: number, length: number): string {
		return decoder.decode(this.bytes().subarray(pointer, pointer + length));
	}

	/** Decodes the zero-terminated UTF-8 string at `pointer`; a null pointer reads as null. */
	readCString(pointer: number): string | null {
		if (pointer === 0) return null;
		const bytes = this.bytes();
		const end = bytes.indexOf(0, pointer);
		return decoder.decode(bytes.subarray(pointer, end));
	}

	/** Writes `text` plus a NUL into `capacity` bytes at `pointer`; returns false when it doesn't fit. */
	writeCString(pointer: number, capacity: number, text: string): boolean {
		const encoded = encoder.encode(text);
		if (encoded.length + 1 > capacity) return false;
		const bytes = this.bytes();
		bytes.set(encoded, pointer);
		bytes[pointer + encoded.length] = 0;
		return true;
	}

	/** Allocates `size` bytes with the module's malloc; throws when it returns NULL. */
	alloc(size: number): number {
		const pointer = this.#allocator.malloc(size);
		if (pointer === 0) throw new RangeError(`sqlite-wasm: out of memory allocating ${size} bytes`);
		return pointer;
	}

	/** Frees a pointer from `alloc()` / `allocCString()` (a null pointer is ignored, like free()). */
	free(pointer: number): void {
		this.#allocator.free(pointer);
	}

	/** Copies `text` into newly allocated memory as a zero-terminated UTF-8 string. Free it with `free()`. */
	allocCString(text: string): CString {
		// Worst-case UTF-8 is three bytes per character (a surrogate pair encodes to four bytes for two). Short text
		// sizes the buffer for that and takes the exact length from the encode, so no intermediate array is allocated
		// and the permanent growth from one call is bounded by the threshold. Longer text encodes first and allocates
		// exactly what it needs: wasm memory never shrinks, and a large bind sized for the worst case would hold
		// three times its bytes forever.
		if (text.length > CSTRING_WORST_CASE_MAX) {
			const encoded = encoder.encode(text);
			const pointer = this.alloc(encoded.length + 1);
			const bytes = this.bytes();
			bytes.set(encoded, pointer);
			bytes[pointer + encoded.length] = 0;
			return { pointer, length: encoded.length };
		}
		const size = text.length * 3 + 1;
		const pointer = this.alloc(size);
		const bytes = this.bytes();
		const { written } = encoder.encodeInto(text, bytes.subarray(pointer, pointer + size - 1));
		bytes[pointer + written] = 0;
		return { pointer, length: written };
	}
}
