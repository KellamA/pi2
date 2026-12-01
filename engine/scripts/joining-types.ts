// Writes the table of Unicode's Joining_Type that `readsOtherwise` (src/devices.ts) judges a non-joiner by (#1141),
// from a copy of DerivedJoiningType.txt given as its one argument:
//
//   curl -sSfO https://www.unicode.org/Public/18.0.0/ucd/extracted/DerivedJoiningType.txt
//   node engine/scripts/joining-types.ts DerivedJoiningType.txt
//
// It prints the lines that go between the backquotes of JOINING_TYPES: one type a line, or several lines for a long one,
// each starting with its letter (C, D, L, R, T), then its code points and ranges in hexadecimal as the file writes them,
// adjacent ranges merged; and, on standard error, the file's version and SHA-256, which the table's comment names. Every
// code point not listed is Non_Joining (U), as the file's @missing line says. Nothing here runs at build or test time:
// the table is committed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const path = process.argv[2];
if (!path) {
	console.error("usage: node engine/scripts/joining-types.ts DerivedJoiningType.txt");
	process.exit(2);
}
const source = readFileSync(path, "utf8");
const version = /^# DerivedJoiningType-([\d.]+)\.txt$/m.exec(source)?.[1];
if (!version) throw new Error("not DerivedJoiningType.txt: its first line names no version");
const byType = new Map<string, [number, number][]>();
for (const line of source.split("\n")) {
	const found = /^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?\s*;\s*([CDLRTU])\b/.exec(line);
	if (!found) continue;
	const type = found[3]!;
	if (type === "U") continue;
	const list = byType.get(type) ?? [];
	list.push([parseInt(found[1]!, 16), parseInt(found[2] ?? found[1]!, 16)]);
	byType.set(type, list);
}
const hex = (code: number) => code.toString(16).toUpperCase().padStart(4, "0");
const width = 116;
const lines: string[] = [];
for (const type of [...byType.keys()].sort()) {
	const merged: [number, number][] = [];
	for (const [from, to] of byType.get(type)!.sort((a, b) => a[0] - b[0])) {
		const last = merged.at(-1);
		if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
		else merged.push([from, to]);
	}
	let line = type;
	for (const [from, to] of merged) {
		const span = from === to ? hex(from) : `${hex(from)}-${hex(to)}`;
		if (line.length + 1 + span.length > width) {
			lines.push(line);
			line = type;
		}
		line += ` ${span}`;
	}
	lines.push(line);
}
console.error(`DerivedJoiningType-${version}.txt, sha256 ${createHash("sha256").update(source).digest("hex")}`);
console.log(lines.join("\n"));
