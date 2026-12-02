// What only a development build may name, and how app/check-release-build.mts finds it named in a release build's
// executable; app/test-release-build.mts tries it. An owner's path (.github/CODEOWNERS), as the check is. Nothing runs
// when it is run by itself.
//
// Swift keeps a string literal of 16 bytes or more as text in the executable, where looking for its bytes finds it. One
// of 15 bytes or fewer is a small string: its bytes and its length are two 64-bit words, which the compiler writes into
// two registers with instructions (on arm64, a MOVZ and up to three MOVKs each), so its text is nowhere in the file.
// `PI2_SHOW`, `PI2_MENU`, `PI2_HUB`, `PI2_TEST_COPY`, `relay-sample` and `push-clock` are all that short (#1168). So a
// name is looked for both ways: as bytes anywhere in the file, and as the two words a small string of it would be, built
// by those instructions in the executable's arm64 code. Another way the compiler might build a word (a load from a
// constant, which the bytes find, or a sum, which nothing here reads) is not looked for.

/**
 * What only a development build reads (docs/development.md): the variables and the copy's own preferences behind its
 * affordances, such as the Devices page's stand-ins for what pi² Remote says (`relay-sample`, `push-clock`, #1161). A
 * release build leaves out the code that reads them at compile time (`PI2_DEVELOPMENT`), so its executable does not
 * name them at all; one that does was built with a development affordance outside that condition, which anyone could
 * switch on.
 */
export const DEVELOPMENT_ONLY = ["PI2_SHOW", "PI2_HUB", "PI2_MENU", "PI2_TEST_COPY", "PI2_WINDOW_BEHIND", "PI2_WINDOW_ORIGIN", "PI2_DRAW_WHEN_HIDDEN", "PI2_APPEARANCE", "relay-sample", "push-clock"] as const;

/** One arm64 slice's code: where `__TEXT,__text` lies in the file. */
export type CodeSection = { offset: number; size: number };

const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_MAGIC_64 = 0xcafebabf;
const CPU_TYPE_ARM64 = 0x0100000c;
const LC_SEGMENT_64 = 0x19;

function cstring(bytes: Buffer, at: number, length: number): string {
	const raw = bytes.subarray(at, at + length);
	const end = raw.indexOf(0);
	return raw.toString("latin1", 0, end === -1 ? length : end);
}

/** The code of a thin 64-bit Mach-O that starts at `base`, if it is for arm64. */
function sliceCode(bytes: Buffer, base: number): CodeSection | null {
	if (bytes.readUInt32LE(base) !== MH_MAGIC_64) throw new Error("not a 64-bit Mach-O executable");
	if (bytes.readUInt32LE(base + 4) !== CPU_TYPE_ARM64) return null;
	const commands = bytes.readUInt32LE(base + 16);
	let at = base + 32;
	for (let i = 0; i < commands; i++) {
		const command = bytes.readUInt32LE(at);
		const size = bytes.readUInt32LE(at + 4);
		if (size < 8) throw new Error("a load command is shorter than its header");
		if (command === LC_SEGMENT_64 && cstring(bytes, at + 8, 16) === "__TEXT") {
			const sections = bytes.readUInt32LE(at + 64);
			for (let s = 0; s < sections; s++) {
				const section = at + 72 + s * 80;
				if (cstring(bytes, section, 16) !== "__text") continue;
				const length = Number(bytes.readBigUInt64LE(section + 40));
				const offset = base + bytes.readUInt32LE(section + 48);
				if (offset + length > bytes.length) throw new Error("__TEXT,__text runs past the end of the file");
				return { offset, size: length };
			}
		}
		at += size;
	}
	throw new Error("an arm64 slice has no __TEXT,__text");
}

/** Every arm64 slice's code, of a thin executable or a universal one. Throws for a file that is neither, or has no
 * arm64 code: its small strings could not be looked for. */
export function arm64Code(bytes: Buffer): CodeSection[] {
	const magic = bytes.readUInt32BE(0);
	const sections: CodeSection[] = [];
	if (magic === FAT_MAGIC || magic === FAT_MAGIC_64) {
		const count = bytes.readUInt32BE(4);
		for (let i = 0; i < count; i++) {
			const entry = magic === FAT_MAGIC ? 8 + i * 20 : 8 + i * 32;
			const offset = magic === FAT_MAGIC ? bytes.readUInt32BE(entry + 8) : Number(bytes.readBigUInt64BE(entry + 8));
			const code = sliceCode(bytes, offset);
			if (code !== null) sections.push(code);
		}
	} else {
		const code = sliceCode(bytes, 0);
		if (code !== null) sections.push(code);
	}
	if (sections.length === 0) throw new Error("the executable has no arm64 code");
	return sections;
}

/** The two words of `text` as a Swift small string on a 64-bit little-endian machine: its UTF-8 bytes from the first,
 * and its length with the flags of an immortal small ASCII string (0xE0) in the last byte of the second. */
export function smallStringWords(text: string): [bigint, bigint] {
	const utf8 = Buffer.from(text, "utf8");
	if (utf8.length > 15 || !/^[\x00-\x7f]*$/.test(text)) throw new Error(`${JSON.stringify(text)} is not a small ASCII string`);
	const raw = Buffer.alloc(16);
	utf8.copy(raw);
	raw[15] = 0xe0 | utf8.length;
	return [raw.readBigUInt64LE(0), raw.readBigUInt64LE(8)];
}

/** The arm64 instructions that put `value` in register `register`: a MOVZ of its lowest 16 bits, and a MOVK for each
 * other 16 bits that are not zero, as the compiler writes them (app/test-release-build.mts writes a name so). */
export function movesOf(value: bigint, register: number): Buffer {
	const words: number[] = [];
	for (let part = 0; part < 4; part++) {
		const bits = Number((value >> BigInt(part * 16)) & 0xffffn);
		if (part === 0) words.push((0xd2800000 | (bits << 5) | register) >>> 0);
		else if (bits !== 0) words.push((0xf2800000 | (part << 21) | (bits << 5) | register) >>> 0);
	}
	const out = Buffer.alloc(words.length * 4);
	words.forEach((word, i) => out.writeUInt32LE(word, i * 4));
	return out;
}

/** Every 64-bit value the code puts in a register with MOVZ and MOVK, as it stands after each of them. */
function valuesMoved(bytes: Buffer, code: CodeSection, into: Set<bigint>): void {
	const registers: (bigint | null)[] = new Array(32).fill(null);
	for (let at = code.offset; at + 4 <= code.offset + code.size; at += 4) {
		const instruction = bytes.readUInt32LE(at);
		const kind = (instruction & 0xff800000) >>> 0;
		const register = instruction & 31;
		const shift = BigInt(((instruction >>> 21) & 3) * 16);
		const bits = BigInt((instruction >>> 5) & 0xffff);
		if (kind === 0xd2800000) {
			// MOVZ Xd, #bits, LSL #shift
			registers[register] = bits << shift;
		} else if (kind === 0xf2800000 && registers[register] !== null) {
			// MOVK Xd, #bits, LSL #shift
			registers[register] = (registers[register]! & ~(0xffffn << shift)) | (bits << shift);
		} else continue;
		into.add(registers[register]!);
	}
}

/** Which of `names` the executable names: as bytes anywhere in it, or, for one of 15 bytes or fewer, as both words of
 * its small string built in its arm64 code. */
export function namedIn(bytes: Buffer, names: readonly string[]): string[] {
	let moved: Set<bigint> | undefined;
	return names.filter((name) => {
		if (bytes.includes(name)) return true;
		if (Buffer.byteLength(name) > 15) return false;
		if (moved === undefined) {
			moved = new Set();
			for (const code of arm64Code(bytes)) valuesMoved(bytes, code, moved);
		}
		const [first, second] = smallStringWords(name);
		return moved.has(first) && moved.has(second);
	});
}
