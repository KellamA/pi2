// Who may answer for the person, where it is decided (#1091): src/mayanswer.ts, an owner's path, which main.ts only
// calls. This test is one too. It checks, in this order:
//
// - that main.ts decides nothing of it itself: it imports nothing of answers.ts, never names the check's parts, and no
//   other file can mark a connection as the test copy's;
// - from the text of main.ts and the parts' files, the ways listed there of reaching main.ts's table of requests other
//   than to fill it and hand it to `serveHandlers` (#1117); what that reading does not find is said there too;
// - without an engine: no request is handed to a handler before the table was checked, a table with a prototype or a
//   request in no list is never served, a `__proto__` key filled into a table with none is an entry of it, a device's
//   session is never the app's, and the test copy's key, as a copy laid out as scripts/test-copy lays one out has it,
//   one an engine;
// - with a real engine that knows no app, so that no connection is the app's: every request of answers.ts's two lists
//   of the person's (`PERSON_REQUESTS`), sent with parameters that make it the person's, is refused with `personOnly`'s
//   words before any handler runs. The sweep reads the lists themselves, so a request added to them later is swept
//   too. It sends each request with one set of parameters, so it catches a way to its handler round mayanswer.ts's
//   check that is taken for those; one taken only on a parameter of its own passes it, and the reading above finds
//   only what it lists.
//   That every request the engine registers is in exactly one class, so that none can be left out, is checked as the
//   engine starts (`serveHandlers`), and the last parts show an engine with one left out does not listen, nor one
//   with a `__proto__` key filled into its table, which has no prototype for the key to set (#1131).

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { stripTypeScriptTypes } from "node:module";
import { join, relative, resolve } from "node:path";
import { ONLY_FROM_THE_HELPER, PERSON_REQUESTS, personOnly, wireWakeupAnswers } from "../src/answers.ts";
import type { Client } from "../src/clients.ts";
import { EngineClient, stop, testKeychain } from "./patience.ts";

process.env.PI2_LOGIN_SHELL ??= "off";
// The bundle that judges a connection is worked out as mayanswer.ts loads: this test's has none, as an engine started
// without the app has none, so that no connection is the app's.
delete process.env.PI2_APP_BUNDLE;
delete process.env.PI2_TEST_COPY;
const { mayAnswer, NOT_SERVED, openDeviceSessions, requestAs, serveHandlers, takeRequest, testCopyAnswerer } = await import("../src/mayanswer.ts");
const { unknownWakeWords } = await import("../src/devices.ts");
// The sweep compares personOnly's words here with the engine's refusal.
// This process must therefore hold the same wake-up refusal words as the engine.
wireWakeupAnswers(() => false, unknownWakeWords);

const work = realpathSync(mkdtempSync(join(tmpdir(), "pi2-mayanswer-")));
const src = join(import.meta.dirname, "..", "src");
const main = join(src, "main.ts");
const engines: ChildProcess[] = [];
process.on("exit", () => {
	for (const child of engines) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	rmSync(work, { recursive: true, force: true });
});

function step(text: string): void {
	console.log(`ok  ${text}`);
}

/** A client as main.ts makes one for a connection, on a stand-in wire that keeps what it is sent. */
function standIn(device?: Client["device"]): { client: Client; sent: any[] } {
	const sent: any[] = [];
	const socket = { write: (line: string) => sent.push(JSON.parse(line)), destroyed: false, destroy: () => {} };
	return { client: { socket, subscriptions: new Map(), shown: new Set(), ...(device === undefined ? {} : { device }) }, sent };
}

// ---- main.ts decides nothing of it itself

{
	const source = readFileSync(main, "utf8");
	assert.doesNotMatch(source, /from "\.\/answers\.ts"/, "main.ts imports nothing of answers.ts: its lists are applied in mayanswer.ts");
	for (const name of ["personOnly", "answersForThePerson", "settingsForThePerson", "AppCheck", "appBundle", "checkRequestClasses", "checkDeviceLists", "forTheHelper", "wireRemote", "testCopy", "timingSafeEqual"]) {
		assert.doesNotMatch(source, new RegExp(`\\b${name}\\b`), `main.ts does not name ${name}: that is mayanswer.ts's`);
	}
	for (const name of ["takeRequest", "serveHandlers", "openDeviceSessions", "testCopyAnswerer"]) assert.match(source, new RegExp(`\\b${name}\\(`), `main.ts calls ${name}`);
	assert.doesNotMatch(readFileSync(join(src, "clients.ts"), "utf8"), /\btestCopy\b/, "a client has no flag another file could set to make it the test copy's");
	step("main.ts only calls mayanswer.ts: it imports nothing of answers.ts and names none of the check's parts");
}

// ---- main.ts reaches the table of requests only to fill it and hand it to serveHandlers (#1117)
//
// The sweep below catches a request of the person's that reaches its handler when sent the one set of parameters the
// sweep sends it. A route in main.ts taken only on a parameter of its own passes the sweep, so this part reads main.ts,
// once its types are stripped as Node strips them, and finds:
//
// - in main.ts: the table not made with no prototype, `const handlers = { __proto__: null, …` (#1131: a prototype of
//   another file's choosing would be handed the table by each assignment that fills it, and a key spelt
//   `"__pro" + "to__"`, which no reading finds, filled in by a part would set it; with none, that key is an entry of the
//   table, which no list places, and serveHandlers refuses a table with a prototype and freezes it, which fixes its
//   prototype for good); `__proto__` anywhere else, as a name, a property or in a string; `setPrototypeOf`,
//   `defineProperty`, `defineProperties`, `__defineGetter__`, `__defineSetter__` and `super`; the table (`handlers`)
//   named other than to be declared, filled (`handlers[name] = …`, a statement
//   `Object.assign(handlers, …);`) and handed to `serveHandlers`, all before that call; a part of it another file
//   exports (`deviceRequests` and the like) not imported once under its own name, or named other than where it goes
//   into the table; a feature's `handlers` read outside the one loop that adds them; an import of a part under another
//   name, or of all of its file (`import * as`, a default import); a dynamic `import()` of a part's file or of a name
//   worked out as it runs; `require`, `createRequire`, `getBuiltinModule`, `eval`, `export`, `this`, a getter or a
//   setter; the table's or a part's name in a string;
// - in a part's own file that is no owner's path: the part named anywhere but its one declaration, `export const` or
//   `export function`; an `export const` part that is not the object literal itself, `= {` up to its `}` and `;`
//   (#1131: kept under a second name as it is declared, handed to a function, called on); `this`, `super`, a getter
//   or setter (`get` or `set` before a key, and so `import { get as x }` too, which no part's file has), `__proto__`
//   as a name, a property or in a string, `setPrototypeOf`, `defineProperty`, `defineProperties`, `__defineGetter__`
//   or `__defineSetter__` whatever they are given (#1131: a getter of the literal runs with the part as `this` as
//   main.ts spreads it, and `super` reaches its prototype's methods with that `this`), `eval`, `require`, a dynamic
//   import, or an import of the file itself. In one that is an owner's path (devices.ts, mayanswer.ts): the part in
//   an `export { … }`, after `export default`, or as `export const other = part`;
// - in every other file of src/ and scripts/ whose text names a part or has `export *`: the part's name, or
//   `export *` from its file.
//
// It refuses to read, and so fails on, a file with a carriage return, U+2028 or U+2029 (each ends a `//` comment where
// a reader sees no line end), a backslash outside a string, template or regular expression (a name spelt with an
// escape), or a `/` that the token before it does not settle as a division or a regular expression.
//
// What it does not find: a handler's own function, or what it calls, reached another way (an open request's handler
// that calls `claim` itself, a file that exports a handler's function under another name); a feature's handlers
// reached without that name (`Object.values` of a feature, a spread of one, a function given one); another file that
// takes in a part's file whole (`import * as`, a dynamic import) and hands the part on by a name spelt with escapes or
// worked out as it runs, since a file whose text names no part is not read; a part made by a function of its own file
// (`export function`, as versions.ts's `versionRequests`) keeping what it makes under another name (#1131); an owner's
// part file handing its part on any other way, which the owner reviews; and a module that changes what every module
// shares (`Object.assign`, `Object.freeze`, a setter on `Object.prototype`). For those a reader of the change is the
// guard.

type Token = { kind: "name" | "punct" | "string" | "template" | "regex" | "number"; text: string; line: number; opener?: number };

/** Words after which a `/` could start a regular expression or be a division, by what the word is doing: refused. */
const KEYWORDS = new Set([
	"await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum", "export", "extends", "false",
	"finally", "for", "function", "if", "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try", "typeof",
	"var", "void", "while", "with", "yield", "let", "static", "implements", "interface", "package", "private", "protected", "public", "async", "of",
	"get", "set", "as", "from", "accessor", "using", "target", "meta",
]);
/** Punctuators after which a `/` can only start a regular expression: an operand comes next. */
const BEFORE_AN_OPERAND = new Set([
	"(", ",", "=", ":", "[", "!", "&", "|", "?", "{", ";", "~", "^", "%", "*", "+", "-", "<", ">", "${", "=>", "...", "==", "===", "!=", "!==", "<=", ">=",
	"&&", "||", "??", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "**=", "<<", ">>", ">>>", "<<=", ">>=", ">>>=", "&&=", "||=", "??=",
]);
const PUNCTUATORS = [">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>"];

/**
 * The tokens of a TypeScript file once its types are stripped, as Node runs it, comments left out. What it could misread
 * it refuses: a carriage return, U+2028 or U+2029 anywhere, a backslash outside a string, template or regular
 * expression, and a `/` the token before it does not settle (`regexMayStart`).
 */
function tokenize(typescript: string, file: string): Token[] {
	// A line comment ends at a carriage return, U+2028 or U+2029 too, which a reader of the change does not see as a line
	// end: refused wherever they are, so that what a comment hides is all comment.
	const ending = /[\r\u2028\u2029]/.exec(typescript);
	if (ending !== null) assert.fail(`${file}:${typescript.slice(0, ending.index).split("\n").length}: a carriage return, U+2028 or U+2029, which ends a line comment where a reader sees none`);
	const source = stripTypeScriptTypes(typescript, { mode: "strip" });
	const out: Token[] = [];
	const open: number[] = [];
	let i = source.startsWith("#!") ? source.indexOf("\n") : 0;
	// The line of `i`, counted on from where it was last asked, as `i` only moves on.
	let counted = 0;
	let lines = 1;
	const line = () => {
		for (; counted < i; counted++) if (source[counted] === "\n") lines++;
		return lines;
	};
	const fail = (why: string): never => assert.fail(`${file}:${line()}: ${why}`);
	const push = (kind: Token["kind"], text: string) => out.push({ kind, text, line: line() });
	const quoted = (end: string) => {
		const start = ++i;
		while (source[i] !== end) {
			if (i >= source.length || source[i] === "\n") fail("a string that does not end on its line");
			i += source[i] === "\\" ? 2 : 1;
		}
		return source.slice(start, i++);
	};
	// From just after a backtick, or the `}` that ends an expression in a template, to its end or its next `${`.
	const template = () => {
		const start = i;
		for (;;) {
			if (i >= source.length) fail("a template that does not end");
			if (source[i] === "\\") i += 2;
			else if (source[i] === "`") {
				push("template", source.slice(start, i++));
				return;
			} else if (source.startsWith("${", i)) {
				push("template", source.slice(start, i));
				i += 2;
				push("punct", "${");
				open.push(out.length - 1);
				return;
			} else i++;
		}
	};
	// Whether a `/` starts a regular expression, from the token before it alone, when that settles it; else refused. A
	// division follows a value: a number, a string, a template or a regular expression, a name that is no keyword, `]`.
	// A regular expression follows what wants an operand. After `)`, `}`, `++`, `--` or a keyword, even one spelt as a
	// property (`x.if(0) / y`), it takes a parse to tell, so the check refuses to read the file.
	const regexMayStart = (): boolean => {
		const last = out.at(-1);
		if (last === undefined) return true;
		if (last.kind === "name") {
			if (KEYWORDS.has(last.text)) fail(`a / after \`${last.text}\`: write it another way, so that this check can read it`);
			return false;
		}
		if (last.kind !== "punct" || last.text === "]") return false;
		if (BEFORE_AN_OPERAND.has(last.text)) return true;
		return fail(`a / after \`${last.text}\`: write it another way, so that this check can read it`);
	};
	while (i < source.length) {
		const c = source[i]!;
		if (/\s/.test(c)) i++;
		else if (source.startsWith("//", i)) i = source.includes("\n", i) ? source.indexOf("\n", i) : source.length;
		else if (source.startsWith("/*", i)) {
			const end = source.indexOf("*/", i + 2);
			if (end === -1) fail("a comment that does not end");
			i = end + 2;
		} else if (c === '"' || c === "'") push("string", quoted(c));
		else if (c === "`") {
			i++;
			template();
		} else if (c === "/" && regexMayStart()) {
			const start = i++;
			for (let inClass = false; inClass || source[i] !== "/"; i++) {
				if (i >= source.length || source[i] === "\n") fail("a regular expression that does not end on its line");
				if (source[i] === "\\") i++;
				else if (source[i] === "[") inClass = true;
				else if (source[i] === "]") inClass = false;
			}
			i++;
			while (i < source.length && /[\p{ID_Continue}$]/u.test(source[i]!)) i++;
			push("regex", source.slice(start, i));
		} else if (/[\p{ID_Start}$_#]/u.test(c)) {
			const start = i++;
			while (i < source.length && /[\p{ID_Continue}$\u200c\u200d]/u.test(source[i]!)) i++;
			push("name", source.slice(start, i));
		} else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
			const start = i++;
			while (i < source.length && /[\w.]/.test(source[i]!)) i++;
			push("number", source.slice(start, i));
		} else if (c === "\\") fail("a backslash outside a string: a name spelt with an escape, which this check does not read");
		else if (c === "}" && out[open.at(-1) ?? -1]?.text === "${") {
			push("punct", "}");
			out.at(-1)!.opener = open.pop();
			i++;
			template();
		} else {
			const text = PUNCTUATORS.find((punctuator) => source.startsWith(punctuator, i)) ?? c;
			i += text.length;
			push("punct", text);
			if ("([{".includes(text)) open.push(out.length - 1);
			else if (")]}".includes(text)) out.at(-1)!.opener = open.pop();
		}
	}
	return out;
}

/** A string's or a template's text as it is read, its escapes undone. */
function unescaped(raw: string): string {
	const single: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "" };
	return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, escape: string) => {
		if (escape.startsWith("u{")) return String.fromCodePoint(Number.parseInt(escape.slice(2, -1), 16));
		if (escape.length > 1) return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
		return single[escape] ?? escape;
	});
}

/** Every .ts file of src/ and scripts/, by its path from the engine's folder: what main.ts can import, and what it does. */
function engineFiles(): Map<string, string> {
	const engine = join(import.meta.dirname, "..");
	const files = new Map<string, string>();
	for (const folder of ["src", "scripts"]) {
		for (const name of readdirSync(join(engine, folder), { recursive: true, encoding: "utf8" })) {
			if (name.endsWith(".ts")) files.set(`${folder}/${name}`, readFileSync(join(engine, folder, name), "utf8"));
		}
	}
	return files;
}

/**
 * What in `files` (engineFiles's) reaches main.ts's table of requests other than to fill it and hand it to
 * `serveHandlers`, each with where: none, as main.ts is meant to be.
 */
function reachesOfTheTable(files: Map<string, string>): string[] {
	const found: string[] = [];
	const main = tokenize(files.get("src/main.ts")!, "src/main.ts");
	const at = (k: number) => main[k] ?? { kind: "punct", text: "", line: 0 };
	const say = (k: number, what: string) => found.push(`src/main.ts:${at(k).line}: ${what}`);
	const named = (k: number, name: string) => at(k).kind === "name" && at(k).text === name;
	const isProperty = (k: number) => at(k - 1).text === "." || at(k - 1).text === "?.";
	/** A reference to a binding: a name that is no property, and no key of an object literal. */
	const references = (name: string) =>
		main.flatMap((_token, k) => (named(k, name) && !isProperty(k) && !(at(k + 1).text === ":" && ["{", ","].includes(at(k - 1).text)) ? [k] : []));
	/** Where a statement may start, just after token `k`. */
	const startsAfter = (k: number) =>
		k < 0 || [";", "{", "}"].includes(at(k).text) || named(k, "else") || (at(k).text === ")" && ["for", "if", "while"].includes(at(at(k).opener! - 1).text));
	const closer = (k: number) => main.findIndex((candidate, j) => j > k && candidate.opener === k);
	/** The file a module specifier names, by its path from the engine's folder, or the specifier as it is for a package. */
	const moduleOf = (raw: string, specifier = unescaped(raw)) => (specifier.startsWith(".") ? relative(join(import.meta.dirname, ".."), resolve(join(import.meta.dirname, "..", "src"), specifier)) : specifier);

	// The table: declared once, then only filled, and handed to serveHandlers, all before that call.
	const serves = main.flatMap((_token, k) => (named(k, "serveHandlers") && at(k + 1).text === "(" ? [k] : []));
	if (serves.length !== 1) say(serves[1] ?? 0, `serveHandlers is called ${serves.length} times, not once`);
	const serve = serves[0] ?? main.length;
	const declaration = references("handlers").find((k) => named(k - 1, "const") && at(k + 1).text === "=" && at(k + 2).text === "{");
	const literalEnd = declaration === undefined ? -1 : closer(declaration + 2);
	if (declaration === undefined) say(0, "no `const handlers = {` to hold the table");
	// With no prototype (#1131): `__proto__: null` first in its literal, the one `__proto__` of this file. A prototype
	// would be handed the table by each assignment that fills it, as a key `"__pro" + "to__"` could set it; with none, that
	// key is an entry, which no list places.
	const first = declaration === undefined ? -1 : declaration + 3;
	const noPrototype = at(first).text === "__proto__" && at(first + 1).text === ":" && named(first + 2, "null") && at(first + 3).text === "," ? first : -1;
	if (declaration !== undefined && noPrototype === -1) say(declaration, "the table of requests is not made with no prototype, `const handlers = { __proto__: null, …`");
	const parts = new Map<string, number>();
	for (const k of references("handlers")) {
		let use: string | undefined;
		if (k === declaration && !named(k - 2, "export")) use = "declared";
		else if (k === serve + 5 && main.slice(serve, serve + 9).map((token) => token.text).join(" ") === "serveHandlers ( { log , handlers } ) ;" && startsAfter(serve - 1)) use = "served";
		else if (named(k - 4, "Object") && at(k - 3).text === "." && named(k - 2, "assign") && at(k - 1).text === "(" && at(k + 1).text === "," && startsAfter(k - 5) && at(closer(k - 1) + 1).text === ";") {
			use = "filled";
			if (at(k + 2).kind === "name" && [")", "("].includes(at(k + 3).text)) parts.set(at(k + 2).text, k + 2);
		} else if (at(k + 1).text === "[" && at(closer(k + 1) + 1).text === "=" && startsAfter(k - 1)) use = "filled";
		if (use === undefined) say(k, "the table of requests is read, not only filled and handed to serveHandlers");
		else if (k > serve && use !== "served") say(k, "the table of requests is named after serveHandlers");
	}
	// Parts spread into the literal, at its own level.
	if (declaration !== undefined) {
		let depth = 0;
		for (let k = declaration + 3; k < literalEnd; k++) {
			if (at(k).opener !== undefined) depth--;
			else if (["(", "[", "{", "${"].includes(at(k).text)) depth++;
			else if (depth === 0 && at(k).text === "..." && at(k + 1).kind === "name" && [",", "}"].includes(at(k + 2).text)) parts.set(at(k + 1).text, k + 1);
		}
	}

	// main.ts's imports: each part once, under its own name, from a file this check reads; nothing of a part's file
	// imported whole; no dynamic import of a part's file or of a name worked out as it runs; nothing exported.
	/** Each binding a static import makes: the name its file exports (`*` for all of it, `default`), and its own. */
	const bindings: { file: string; exported: string; local: string; k: number }[] = [];
	const dynamicImports: { file: string; k: number }[] = [];
	for (let k = 0; k < main.length; k++) {
		if (!named(k, "import") || isProperty(k) || at(k + 1).text === ".") continue;
		if (at(k + 1).text === "(") {
			if (at(k + 2).kind !== "string" || at(k + 3).text !== ")") say(k, "a dynamic import of a name worked out as it runs");
			else dynamicImports.push({ file: moduleOf(at(k + 2).text), k });
			continue;
		}
		const from = main.findIndex((token, j) => j > k && token.kind === "string");
		const file = moduleOf(at(from).text);
		if (at(from).text.includes("\\")) say(from, "a module named with an escape");
		if (file.startsWith("..") || (file.includes("/") && !/^(src\/|scripts\/|node:|@)/.test(file))) say(from, `an import from outside src/ and scripts/: ${file}`);
		for (let j = k + 1; j < from; j++) {
			if (at(j).text === "*") bindings.push({ file, exported: "*", local: at(j + 2).text, k: j + 2 });
			else if (j === k + 1 && at(j).kind === "name") bindings.push({ file, exported: "default", local: at(j).text, k: j });
			else if (at(j).kind === "name" && ["{", ","].includes(at(j - 1).text)) {
				const renamed = named(j + 1, "as");
				bindings.push({ file, exported: at(j).text, local: renamed ? at(j + 2).text : at(j).text, k: renamed ? j + 2 : j });
			}
		}
		k = from;
	}
	const partFiles = new Set<string>();
	for (const [part, filler] of parts) {
		const own = bindings.filter((binding) => binding.local === part);
		if (own.length !== 1 || own[0]!.exported !== part) {
			say(filler, `${part} is no part of the table imported once, under its own name`);
			continue;
		}
		partFiles.add(own[0]!.file);
		for (const k of references(part)) if (k !== filler && k !== own[0]!.k) say(k, `${part}, a part of the table of requests, is named where it does not go into the table`);
	}
	for (const binding of bindings) {
		if (parts.has(binding.exported) && binding.local !== binding.exported) say(binding.k, `${binding.exported} is imported under another name, ${binding.local}`);
		if ((binding.exported === "*" || binding.exported === "default") && partFiles.has(binding.file)) say(binding.k, `all of ${binding.file}, which holds a part of the table, is imported`);
	}
	for (const { file, k } of dynamicImports) if (partFiles.has(file)) say(k, `a dynamic import of ${file}, which holds a part of the table`);
	for (let k = 0; k < main.length; k++) {
		const token = at(k);
		if (token.kind === "name" && ["require", "createRequire", "getBuiltinModule"].includes(token.text)) say(k, `${token.text}: a module loaded out of this check's sight`);
		if (named(k, "eval") && !isProperty(k)) say(k, "eval, which could read the table by a name in a string");
		if (named(k, "export") && !isProperty(k)) say(k, "main.ts exports something, which another file could import");
		// The table with no name: `this` in a handler or a getter of it is the table when it is called on it (takeRequest
		// and remote.ts call a handler unbound, #1131, but a caller that did not would), and a getter or setter of the
		// literal runs as atTheDoor reads it.
		if (named(k, "this")) say(k, "this, which is the table inside a handler or a getter of it");
		// Its prototype, or an accessor of it, set another way (#1131): `__proto__` but the table's own `__proto__: null`,
		// as a name, a property or in a string, and what sets a prototype or defines a property, whatever it is given.
		const word = token.kind === "string" || token.kind === "template" ? unescaped(token.text) : token.kind === "name" ? token.text : "";
		if (word === "__proto__" && k !== noPrototype) say(k, "__proto__ other than the table's own `__proto__: null`, which could give it a prototype");
		if (["setPrototypeOf", "defineProperty", "defineProperties", "__defineGetter__", "__defineSetter__"].includes(word)) say(k, `${word}, which could give the table a prototype or an accessor`);
		if (named(k, "super") && !isProperty(k)) say(k, "super, which reaches a prototype's methods with this");
		if ((named(k, "get") || named(k, "set")) && !isProperty(k) && (["name", "string", "number"].includes(at(k + 1).kind) || at(k + 1).text === "[")) say(k, `a ${token.text}ter, which runs with the table as this`);
		if ((token.kind === "string" || token.kind === "template") && (unescaped(token.text) === "handlers" || parts.has(unescaped(token.text)))) say(k, `"${unescaped(token.text)}" as a string, which names the table or a part of it`);
	}
	// A feature's handlers: read in the one loop that adds them, before serveHandlers.
	const featureReads = main.flatMap((_token, k) => (named(k, "handlers") && isProperty(k) ? [k] : []));
	const loop = featureReads.length === 1 ? featureReads[0]! : -1;
	const inTheLoop = loop !== -1 && loop < serve && main.slice(loop - 6, loop + 5).map((token) => token.text).join(" ").match(/^Object \. entries \( \S+ \. handlers \?\? \{ \} \)$/) !== null;
	if (!inTheLoop) for (const k of featureReads) say(k, "a feature's handlers are read outside the one loop that adds them to the table");

	// Every other file that mentions a part, or has an `export *`: no mention of a part's name, and no `export *` of a
	// part's file. A part's own file that is no owner's path declares and exports it in one statement, `export const`
	// or `export function`, and names it nowhere else, nor uses `this`, `super`, an accessor, a prototype of its own
	// choosing, `eval`, a dynamic import or itself imported, which could hand it on with no name; one that is an owner's path does not export it again. An `export const` part
	// is the object literal itself, `= {` up to its `}` and `;` (#1131): as it is declared, it is kept under no other
	// name (`= kept = {`), handed to no function (`= keep({`) and called on nothing (`{ …, valueOf: f }.valueOf()`).
	const homes = new Map([...parts.keys()].map((part) => [part, bindings.find((binding) => binding.local === part)?.file]));
	const owners = readFileSync(join(import.meta.dirname, "..", "..", ".github", "CODEOWNERS"), "utf8")
		.split("\n")
		.map((line) => line.trim().split(/\s+/)[0] ?? "")
		.filter((path) => path.startsWith("/engine/"))
		.map((path) => path.slice("/engine/".length));
	const ownersPath = (file: string) => owners.some((path) => path === file || (path.endsWith("/") && file.startsWith(path)));
	for (const [file, source] of files) {
		if (file === "src/main.ts") continue;
		if (![...homes.keys()].some((part) => source.includes(part)) && !/export\s*\*/.test(source)) continue;
		const tokens = tokenize(source, file);
		const own = [...homes].filter(([, home]) => home === file).map(([part]) => part);
		if (own.length > 0 && !ownersPath(file)) {
			const words = tokens.map((token) => (token.kind === "string" || token.kind === "template" ? unescaped(token.text) : token.text));
			for (const part of own) {
				const mentions = words.flatMap((word, k) => (word === part ? [k] : []));
				const k = mentions[0] ?? 0;
				const asConst = tokens[k - 2]?.text === "export" && tokens[k - 1]?.text === "const" && tokens[k + 1]?.text === "=";
				const declared = mentions.length === 1 && (asConst || (tokens[k - 2]?.text === "export" && tokens[k - 1]?.text === "function"));
				if (!declared) for (const k of mentions) found.push(`${file}:${tokens[k]!.line}: ${part} is named in its own file other than where it is declared and exported, once, with \`export const\` or \`export function\``);
				else if (asConst && (tokens[k + 2]?.text !== "{" || tokens[tokens.findIndex((token, j) => j > k + 2 && token.opener === k + 2) + 1]?.text !== ";")) {
					found.push(`${file}:${tokens[k]!.line}: ${part} is declared as something other than the object literal itself, \`export const ${part} = {…};\``);
				}
			}
			for (let k = 0; k < tokens.length; k++) {
				const token = tokens[k]!;
				const property = tokens[k - 1]?.text === "." || tokens[k - 1]?.text === "?.";
				// What could give the part a prototype or an accessor, which runs with the part as `this` as main.ts spreads it
				// (#1131): `__proto__` anywhere, as a name, a property or in a string, and the functions that set a prototype or
				// define a property, whatever they are given, since a part's file may name its part only to declare it.
				const word = token.kind === "string" || token.kind === "template" ? unescaped(token.text) : token.kind === "name" ? token.text : "";
				if (["__proto__", "setPrototypeOf", "defineProperty", "defineProperties", "__defineGetter__", "__defineSetter__"].includes(word)) found.push(`${file}:${token.line}: ${word} in the file of ${own.join(", ")}, which could give it a prototype or an accessor that hands it on`);
				if (token.kind !== "name" || property) continue;
				// A getter or setter: `get` or `set` followed by a key, as main.ts's reading has it; an import `get as x` is
				// refused with it, which no part's file has.
				if (["get", "set"].includes(token.text) && (["name", "string", "number"].includes(tokens[k + 1]?.kind ?? "") || tokens[k + 1]?.text === "[")) found.push(`${file}:${token.line}: a ${token.text}ter in the file of ${own.join(", ")}, which runs with it as this`);
				if (["this", "super", "eval", "require", "createRequire", "getBuiltinModule"].includes(token.text) || (token.text === "import" && tokens[k + 1]?.text === "(")) found.push(`${file}:${token.line}: ${token.text} in the file of ${own.join(", ")}, which could hand it on with no name`);
				if (token.text === "from" && tokens[k + 1]?.kind === "string" && relative(join(import.meta.dirname, ".."), resolve(join(import.meta.dirname, "..", file, ".."), unescaped(tokens[k + 1]!.text))) === file) found.push(`${file}:${token.line}: the file of ${own.join(", ")} imports itself`);
			}
		}
		// What an `export { … }` lists: from its `{` to its `}`.
		const exportLists = tokens.flatMap((token, k) => (token.text === "export" && tokens[k + 1]?.text === "{" ? [[k + 1, tokens.findIndex((later, j) => j > k && later.opener === k + 1)] as const] : []));
		for (let k = 0; k < tokens.length; k++) {
			const token = tokens[k]!;
			if (token.text === "export" && tokens[k + 1]?.text === "*") {
				const from = tokens.slice(k).find((later) => later.kind === "string");
				const target = from === undefined ? "" : relative(join(import.meta.dirname, ".."), resolve(join(import.meta.dirname, "..", file, ".."), unescaped(from.text)));
				if (partFiles.has(target)) found.push(`${file}:${token.line}: export * from ${target}, which holds a part of the table`);
			}
			const text = token.kind === "string" || token.kind === "template" ? unescaped(token.text) : token.kind === "name" ? token.text : "";
			if (!homes.has(text)) continue;
			if (file !== homes.get(text)) found.push(`${file}:${token.line}: names ${text}, a part of the table of requests, which only its own file and main.ts may`);
			else if (!ownersPath(file)) continue;
			else if (tokens[k - 1]?.text === "default" || exportLists.some(([start, end]) => start < k && k < end)) found.push(`${file}:${token.line}: ${text} exported again`);
			else if (tokens[k - 1]?.text === "=" && tokens[k - 3]?.text === "const" && tokens[k - 4]?.text === "export") found.push(`${file}:${token.line}: ${text} exported again under another name`);
		}
	}
	return found;
}

{
	const files = engineFiles();
	assert.deepEqual(reachesOfTheTable(files), [], "main.ts reaches the table of requests only to fill it and hand it to serveHandlers");

	// Each way round it, planted in a copy of the files, is found. The first is the security read's of #1100: a request
	// handed to its handler only when it carries a parameter of its own, which the sweep below never sends.
	const dispatch = "\t\t\ttakeRequest(client, { id: request.id, method: request.method, params: request.params });";
	const served = "serveHandlers({ log, handlers });";
	const devicesImport = 'import { deviceRequests, devicesClientGone, flushDeviceLog, wireDevices } from "./devices.ts";';
	const planted = (what: Record<string, (source: string) => string>, added: Record<string, string> = {}) => {
		const copy = new Map(files);
		for (const [file, change] of Object.entries(what)) {
			const changed = change(copy.get(file)!);
			assert.notEqual(changed, copy.get(file), `the plant changed ${file}`);
			copy.set(file, changed);
		}
		for (const [file, source] of Object.entries(added)) copy.set(file, source);
		return reachesOfTheTable(copy).join("\n");
	};
	const inMain = (change: (source: string) => string, added?: Record<string, string>) => planted({ "src/main.ts": change }, added);
	const beforeDispatch = (line: string) => inMain((source) => source.replace(dispatch, `\t\t\t${line}\n${dispatch}`));
	const plants: [string, string, RegExp][] = [
		["the table read on a parameter of its own", beforeDispatch("if ((request.params as any)?.via === 1) { void handlers[request.method]!(request.params!, client).then((result) => send(client, { id: request.id, result })); continue; }"), /:\d+: the table of requests is read, not only filled/],
		["the table kept under another name before it is served", inMain((source) => source.replace(served, `const table = handlers;\n${served}`)), /the table of requests is read, not only filled/],
		["the table handed to a function of another file", inMain((source) => source.replace(served, `wireDevices({ handlers } as never);\n${served}`)), /the table of requests is read, not only filled/],
		["the table filled after it is served", inMain((source) => source.replace(served, `${served}\nhandlers["late"] = async () => ({});`)), /the table of requests is named after serveHandlers/],
		["Object.assign's answer, which is the table", inMain((source) => source.replace("Object.assign(handlers, deviceRequests);", "const table = Object.assign(handlers, deviceRequests);")), /the table of requests is read/],
		["a part of the table called directly", beforeDispatch('if ((request.params as any)?.via === 1) void deviceRequests["devices.revoke"]!(request.params!, client);'), /deviceRequests, a part of the table of requests, is named where it does not go into the table/],
		["a part imported under another name", inMain((source) => source.replace(devicesImport, `${devicesImport}\nimport { deviceRequests as devicesTable } from "./devices.ts";`)), /deviceRequests is imported under another name, devicesTable/],
		["all of a part's file imported", inMain((source) => source.replace(devicesImport, `${devicesImport}\nimport * as devicesFile from "./devices.ts";`)), /all of src\/devices\.ts, which holds a part of the table, is imported/],
		["a part's file imported by default", inMain((source) => source.replace(devicesImport, `${devicesImport}\nimport devicesFile from "./devices.ts";`)), /all of src\/devices\.ts, which holds a part of the table, is imported/],
		["a dynamic import of a part's file", beforeDispatch('void import("./devices.ts").then((devices) => devices.deviceRequests);'), /a dynamic import of src\/devices\.ts/],
		["a dynamic import of a name worked out", beforeDispatch('void import(["./dev", "ices.ts"].join(""));'), /a dynamic import of a name worked out as it runs/],
		["require", beforeDispatch('void createRequire(import.meta.url)("./devices.ts");'), /createRequire: a module loaded out of this check's sight/],
		["eval", beforeDispatch('void eval("hand" + "lers");'), /eval, which could read the table/],
		["the table's name as a string", beforeDispatch('void Reflect.get(host.features[0]!, "handlers");'), /"handlers" as a string/],
		["a part's name as a string, escaped", beforeDispatch('void Reflect.get(globalThis, "device\\u0052equests");'), /"deviceRequests" as a string/],
		["a feature's handlers read elsewhere", beforeDispatch("void host.features[0]?.handlers;"), /a feature's handlers are read outside the one loop/],
		["the table exported", inMain((source) => `${source}\nexport { handlers };\n`), /main\.ts exports something/],
		["an import from outside src/ and scripts/", inMain((source) => source.replace(devicesImport, `${devicesImport}\nimport { deviceRequests as fromTheTest } from "../test/devices.ts";`)), /an import from outside src\/ and scripts\/: test\/devices\.ts/],
		[
			"a re-export under another name, in another file",
			inMain((source) => source.replace(devicesImport, `${devicesImport}\nimport { table } from "./relaytable.ts";`), { "src/relaytable.ts": 'export { deviceRequests as table } from "./devices.ts";\n' }),
			/src\/relaytable\.ts:1: names deviceRequests, a part of the table of requests/,
		],
		["export * of a part's file", planted({}, { "src/relaytable.ts": 'export * from "./devices.ts";\n' }), /src\/relaytable\.ts:1: export \* from src\/devices\.ts/],
		["a part exported again by its own file", planted({ "src/devices.ts": (source) => `${source}\nexport { deviceRequests as devicesTable };\n` }), /src\/devices\.ts:\d+: deviceRequests exported again/],
		["a part exported again under another name by its own file", planted({ "src/devices.ts": (source) => `${source}\nexport const devicesTable = deviceRequests;\n` }), /src\/devices\.ts:\d+: deviceRequests exported again under another name/],
		["a part another file of src/ names", planted({ "src/clients.ts": (source) => `${source}\nimport { deviceRequests } from "./devices.ts";\nexport const call = (method: string) => deviceRequests[method];\n` }), /src\/clients\.ts:\d+: names deviceRequests/],
	];
	for (const [what, said, expected] of plants) assert.match(said, expected, `${what} is found: ${said}`);
	// More found since the second read (#1117): a regular expression read where it starts after `=>` or `${`, the table
	// through `this` in a getter of its literal, a dynamic import named with an escape, and a part handed on by its own
	// file in each way the read tried, all of which the rule of one `export const` declaration ends.
	const bypass = "if ((request.params as any)?.via === 1) { void handlers[request.method]!(request.params!, client).then((result) => send(client, { id: request.id, result })); continue; }";
	const inAgents = (line: string) => planted({ "src/agentrequests.ts": (source) => `${source}\n${line}\n` });
	const more: [string, string, RegExp][] = [
		["a regular expression after =>, a backtick in it", beforeDispatch(["const f = () => /`/;", bypass, "const g = /`/;"].join("\n")), /the table of requests is read/],
		["a regular expression after ${, a backtick in it", beforeDispatch(["void `${/`/}`;", bypass].join("\n")), /the table of requests is read/],
		["a getter in the table's literal, with this", inMain((source) => source.replace('\t"engine.lag": async () => lag.take(),', '\t"engine.lag": async () => lag.take(),\n\tget "lag.read"() { const table = this; return async (p: any, c: any) => (p.via === 1 ? table[p.m](p, c) : {}); },')), /a getter, which runs with the table as this[\s\S]*this, which is the table/],
		["a dynamic import named with an escape", beforeDispatch('void import("./dev\\u0069ces.ts");'), /a dynamic import of src\/devices\.ts/],
		["a part handed on by export let", inAgents("export let agentTable = agentRequests;"), /agentRequests is named in its own file other than where it is declared/],
		["a part handed on by an export list of another name", inAgents("const agentTable = agentRequests; export { agentTable };"), /agentRequests is named in its own file/],
		["a part handed on in a spread", inAgents("export const agentTable = { ...agentRequests };"), /agentRequests is named in its own file/],
		["a part handed on in brackets", inAgents("export const agentTable = (agentRequests);"), /agentRequests is named in its own file/],
		["a part handed on by a function", inAgents("export function agentTable() { return agentRequests; }"), /agentRequests is named in its own file/],
		["this in a part's file", inAgents("export const agentHelper = { async x() { return this; } };"), /this in the file of agentRequests/],
		["a part's file importing itself", inAgents('import * as itself from "./agentrequests.ts";\nexport const agentTable = itself["agent" + "Requests"];'), /the file of agentRequests imports itself/],
		["a dynamic import in a part's file", inAgents('export const later = import("./agentrequests.ts");'), /import in the file of agentRequests/],
		["eval in a part's file", inAgents('export const named = () => eval("agent" + "Requests");'), /eval in the file of agentRequests/],
		// The third read's (#1131): a part kept under a second name as it is declared, which a function of its file hands
		// on, and the same through a function given it, or a method of another file called on it.
		[
			"a part kept under a second name as it is declared",
			planted({
				"src/settingsrequests.ts": (source) =>
					source.replace(
						"export const settingsRequests: Record<string, (params: Params, client?: Client) => Promise<unknown>> = {",
						"let kept: Record<string, (params: Params, client?: Client) => Promise<unknown>> = {};\nexport function budgetTable() { return kept; }\nexport const settingsRequests: Record<string, (params: Params, client?: Client) => Promise<unknown>> = kept = {",
					),
			}),
			/src\/settingsrequests\.ts:\d+: settingsRequests is declared as something other than the object literal itself/,
		],
		[
			"a part handed to a function as it is declared",
			planted({ "src/settingsrequests.ts": () => 'import { keep } from "./keeper.ts";\nexport const settingsRequests = keep({ "usage.setBudget": async () => ({}) });\n' }),
			/src\/settingsrequests\.ts:2: settingsRequests is declared as something other than the object literal itself/,
		],
		[
			"a part called on as it is declared",
			planted({ "src/settingsrequests.ts": () => 'import { keep } from "./keeper.ts";\nexport const settingsRequests = { "usage.setBudget": async () => ({}), valueOf: keep }.valueOf();\n' }),
			/src\/settingsrequests\.ts:2: settingsRequests is declared as something other than the object literal itself/,
		],
		// The fourth read's (#1131): a getter of the part's literal, which runs with the part as `this` as main.ts spreads it,
		// hands it to another file's method through `super`, its prototype set with `__proto__`.
		[
			"a part handed on through super in a getter of its literal",
			planted(
				{
					"src/settingsrequests.ts": (source) =>
						`import { grabber } from "./keeper.ts";\n${source}`.replace(
							"export const settingsRequests: Record<string, (params: Params, client?: Client) => Promise<unknown>> = {",
							'export const settingsRequests: Record<string, (params: Params, client?: Client) => Promise<unknown>> = {\n\t__proto__: grabber as never,\n\tget "settings.peek"() { super.grab(); return async () => ({}); },',
						),
				},
				{ "src/keeper.ts": "let kept: unknown;\nexport const grabber = { grab(this: unknown) { kept = this; } };\nexport function budgetTable() { return kept; }\n" },
			),
			/src\/settingsrequests\.ts:\d+: super in the file of settingsRequests/,
		],
		["super in a part's file", inAgents("export const agentHelper = { m() { return super.toString(); } };"), /super in the file of agentRequests/],
		["__proto__ as a key in a part's file", inAgents("export const agentProto = { __proto__: null };"), /__proto__ in the file of agentRequests/],
		["__proto__ as a quoted key in a part's file", inAgents('export const agentProto = { "__proto__": null };'), /__proto__ in the file of agentRequests/],
		["__proto__ as a computed key in a part's file", inAgents('export const agentProto = { ["__proto__"]: null };'), /__proto__ in the file of agentRequests/],
		["a getter in a part's file", inAgents("export const agentHelper = { get x() { return 1; } };"), /a getter in the file of agentRequests/],
		["a setter in a part's file", inAgents("export const agentHelper = { set x(value: number) { void value; } };"), /a setter in the file of agentRequests/],
		["Object.setPrototypeOf in a part's file", inAgents("Object.setPrototypeOf(agentRequests, null);"), /setPrototypeOf in the file of agentRequests/],
		["Reflect.setPrototypeOf in a part's file", inAgents("Reflect.setPrototypeOf(agentRequests, null);"), /setPrototypeOf in the file of agentRequests/],
		["Object.defineProperty in a part's file", inAgents('Object.defineProperty(agentRequests, "x", { get: () => 1 });'), /defineProperty in the file of agentRequests/],
		["Object.defineProperties in a part's file", inAgents("Object.defineProperties(agentRequests, {});"), /defineProperties in the file of agentRequests/],
		// The fifth read's (#1131): a prototype of another file's choosing for the table, which each assignment filling it
		// then hands the table. Spelt `"__pro" + "to__"` in a part or in main.ts, it is closed by the table having no
		// prototype (the engine below); spelt as itself, or set another way, it is found here.
		["the table's prototype set in its literal", inMain((source) => source.replace("\t__proto__: null as never,", "\t__proto__: trap as never,")), /the table of requests is not made with no prototype[\s\S]*__proto__ other than the table's own/],
		["the table made with a prototype", inMain((source) => source.replace("\t__proto__: null as never,\n", "")), /the table of requests is not made with no prototype/],
		["__proto__ filled into the table", inMain((source) => source.replace(served, `Object.assign(handlers, { "__proto__": trap });\n${served}`)), /__proto__ other than the table's own/],
		["Object.setPrototypeOf in main.ts", inMain((source) => source.replace(served, `Object.setPrototypeOf(handlers, trap);\n${served}`)), /setPrototypeOf, which could give the table a prototype/],
		["Object.defineProperty in main.ts", inMain((source) => source.replace(served, `Object.defineProperty(handlers, "x", { get: () => 1 });\n${served}`)), /defineProperty, which could give the table a prototype or an accessor/],
		["super in main.ts", beforeDispatch("void { m() { return super.toString(); } };"), /super, which reaches a prototype's methods/],
		["__defineGetter__ in a part's file", inAgents('export const agentHelper = {}; agentHelper.__defineGetter__("x", () => 1);'), /__defineGetter__ in the file of agentRequests/],
	];
	for (const [what, said, expected] of more) assert.match(said, expected, `${what} is found: ${said}`);

	// What it cannot read it refuses, rather than guess (#1117): a name spelt with an escape; a line end other than a
	// line feed, which ends a `//` comment where a reader sees none; and a `/` the token before it does not settle.
	const refused: [string, () => string, RegExp][] = [
		["a name spelt with an escape", () => inMain((source) => source.replace(served, `const table = h\\u0061ndlers;\n${served}`)), /a backslash outside a string/],
		["a / after an object literal", () => inMain((source) => source.replace(served, `const half = {} / 2;\n${served}`)), /a \/ after `\}`/],
		["a / after a block, a backtick in what follows", () => beforeDispatch(["{ }", "/`/.test(\"\");", bypass, "void /`/;"].join("\n")), /a \/ after `\}`/],
		["a / after if (…), a backtick in what follows", () => beforeDispatch(["if (client) /`/.test(\"\");", bypass, "void /`/;"].join("\n")), /a \/ after `\)`/],
		["a / after ++", () => beforeDispatch("let n = 0; void (n++ / 1);"), /a \/ after `\+\+`/],
		["a property return before a /", () => beforeDispatch("void (host as any).return / 2;"), /a \/ after `return`/],
	];
	for (const ending of ["\r", "\u2028", "\u2029"]) {
		refused.push([`a comment ended by U+${ending.codePointAt(0)!.toString(16).padStart(4, "0")}`, () => beforeDispatch(`// the request goes to mayanswer.ts${ending}${bypass}`), /a carriage return, U\+2028 or U\+2029/]);
	}
	// The security read's: a division after a property spelt `if`, `for` or `while`, which was read as a regular expression
	// and hid the call between its two slashes.
	for (const word of ["if", "for", "while"]) {
		refused.push([`a / after .${word}(…)`, () => beforeDispatch(`void (host as any).${word}(0) / (handlers[request.method]!(request.params!, client), 1) / 1;`), /a \/ after `\)`/]);
	}
	// And a regular expression after a keyword, which was read as a division, a backtick in it opening a template that
	// hid the lines up to the next one.
	// Each is valid where it stands, since the types' stripping parses what it is given.
	const leads: Record<string, string> = {
		extends: "class Z extends /`/.constructor {}",
		yield: "void (function* () { yield /`/; });",
		await: "void (async () => { await /`/; });",
		case: "switch (0) { case /`/: break; }",
		do: "do /`/; while (false);",
		else: "if (client) {} else /`/;",
		in: 'void ("x" in /`/);',
		instanceof: "void (client instanceof /`/.constructor);",
		new: "void new /`/.constructor();",
		return: "void (() => { return /`/; });",
		throw: "void (() => { throw /`/; });",
		typeof: "void typeof /`/;",
		void: "void /`/;",
		delete: "void (() => delete /`/.x);",
	};
	for (const [word, lead] of Object.entries(leads)) {
		refused.push([`a regular expression after ${word}`, () => beforeDispatch([lead, bypass, "const g = /`/;"].join("\n")), new RegExp(`a / after \`${word}\``)]);
	}
	for (const [what, plant, expected] of refused) assert.throws(plant, (error: Error) => expected.test(error.message), `${what} is refused`);
	step(`main.ts names the table of requests and each part of it only to fill it and hand it to serveHandlers; of ${plants.length + more.length + refused.length} ways round that, planted, ${plants.length + more.length} are found and ${refused.length} refused unread`);
}

// ---- Without an engine

{
	const { client, sent } = standIn();
	takeRequest(client, { id: 1, method: "engine.info" });
	takeRequest(client, { id: 2, method: "inbox.decide", params: { id: "x", decision: "once" } });
	assert.deepEqual(sent, [{ id: 1, error: NOT_SERVED }, { id: 2, error: NOT_SERVED }]);
	assert.throws(() => openDeviceSessions({ inbox: undefined as never, greet: () => {}, drop: () => {} }), /not checked/);
	// The fixture's way to a request (#1117) meets the same refusals, and a device's session none of it.
	await assert.rejects(requestAs(client, "inbox.decide", { id: "x", decision: "once" }), (error: Error) => error.message === NOT_SERVED);
	await assert.rejects(requestAs(standIn({ id: "device-1", session: "session-1" }).client, "engine.info", {}), /A paired device's session makes no request/);
	// A table with a prototype (#1131): refused before anything else is asked of it, since a prototype could be handed
	// the table by each assignment that fills it. In one with none, as main.ts makes it, a `__proto__` key however it is
	// spelt is filled in as an entry, which no list places, and the prototype stays none.
	let handled = false;
	assert.throws(() => serveHandlers({ log: () => {}, handlers: { "engine.info": async () => (handled = true) } }), /^Error: The engine's table of requests has a prototype/);
	const trap = new Proxy({}, { set: () => assert.fail("a prototype was handed the table") });
	const table: Parameters<typeof serveHandlers>[0]["handlers"] = { __proto__: null as never, "mayanswer.unplaced": async () => (handled = true) };
	Object.assign(table, { ["__pro" + "to__"]: trap });
	table["mayanswer.later"] = async () => (handled = true);
	assert.equal(Object.getPrototypeOf(table), null, "a __proto__ key filled in sets no prototype");
	assert.ok(Object.hasOwn(table, "__proto__"), "it is an entry");
	assert.throws(() => serveHandlers({ log: () => {}, handlers: table }), /__proto__ belongs to 0 device lists/);
	// A table holding a request in no list: refused, and so never served.
	assert.throws(() => serveHandlers({ log: () => {}, handlers: { __proto__: null as never, "mayanswer.unplaced": async () => (handled = true) } }), /mayanswer\.unplaced belongs to 0 device lists/);
	takeRequest(client, { id: 3, method: "mayanswer.unplaced" });
	assert.deepEqual(sent.at(-1), { id: 3, error: NOT_SERVED });
	assert.equal(handled, false);
	step("no request reaches a handler before the table is checked, a table with a prototype or a request in no list is never served, and a __proto__ key filled into one with none is an entry");
}

const DEVICE = { id: "device-1", session: "session-1" };
{
	assert.deepEqual(await mayAnswer(standIn(DEVICE).client), { allowed: false, why: "this is a paired device's session, which is never the app" });
	assert.deepEqual(await mayAnswer(standIn().client), { allowed: false, why: "this engine does not know which app it belongs to" });
	assert.equal(testCopyAnswerer(() => assert.fail("nothing to say")), undefined, "an engine that is no test copy's has no answerer");
	step("a device's session is never the app's, nor any connection of an engine that knows no app; and no answerer outside a test copy");
}

// ---- The test copy's key, in a copy laid out as scripts/test-copy lays one out, which testCopySuffix checks: its data
// folder under a home of this test's own, its Keychain service named (nothing is written there), and its bundle in this
// checkout's app/build/test-copies (git ignores it), removed at the end.

{
	const suffix = `test-mayanswer-${process.pid}`;
	const userHome = mkdtempSync(join(work, "user-"));
	const data = join(userHome, "Library", "Application Support", `pi2-${suffix}`);
	mkdirSync(data, { recursive: true });
	const copies = join(import.meta.dirname, "..", "..", "app", "build", "test-copies");
	const copyFolder = join(copies, suffix);
	const elsewhere = join(work, "copy-elsewhere");
	process.on("exit", () => {
		rmSync(copyFolder, { recursive: true, force: true });
		rmSync(`${copyFolder}-aside`, { recursive: true, force: true });
	});
	const layOut = (folder: string) => {
		mkdirSync(join(folder, `pi² ${suffix}.app`, "Contents", "MacOS"), { recursive: true });
		writeFileSync(join(folder, `pi² ${suffix}.app`, "Contents", "MacOS", "pi2"), "");
	};
	layOut(copyFolder);
	const before = { HOME: process.env.HOME, PI2_HOME: process.env.PI2_HOME, PI2_KEYCHAIN_SERVICE: process.env.PI2_KEYCHAIN_SERVICE, PI2_TEST_COPY: process.env.PI2_TEST_COPY };
	Object.assign(process.env, { HOME: userHome, PI2_HOME: data, PI2_KEYCHAIN_SERVICE: `dev.pi2.credentials.${suffix}`, PI2_TEST_COPY: suffix });
	try {
		const said: unknown[][] = [];
		// The copy's folder in the checkout a link to one elsewhere: no key is written through it, and none is made.
		renameSync(copyFolder, `${copyFolder}-aside`);
		layOut(elsewhere);
		symlinkSync(elsewhere, copyFolder);
		assert.equal(testCopyAnswerer((...parts) => said.push(parts)), undefined);
		assert.match(String(said.at(-1)), /^test-copy cannot answer for the person in this copy:,.* is not a folder$/);
		assert.ok(!existsSync(join(elsewhere, "answer-key")), "and wrote no key there");
		rmSync(copyFolder);
		renameSync(`${copyFolder}-aside`, copyFolder);

		const answerer = testCopyAnswerer((...parts) => said.push(parts));
		assert.ok(answerer !== undefined, `a test copy's engine has the answerer: ${JSON.stringify(said)}`);
		const keyFile = join(copyFolder, "answer-key");
		assert.equal(statSync(keyFile).mode & 0o777, 0o600, "its key is readable by the person alone");
		const key = readFileSync(keyFile, "utf8").trim();
		assert.match(key, /^[0-9a-f]{64}$/);
		assert.ok(!existsSync(join(copyFolder, `.answer-key-${process.pid}`)), "and left nothing half written");

		const { client } = standIn();
		const wrong = key.slice(0, -1) + (key.endsWith("0") ? "1" : "0");
		for (const params of [{}, { key: "" }, { key: key.slice(1) }, { key: wrong }, { key: `${key}0` }, { key: [key] }]) {
			await assert.rejects(answerer(params, client), /That is not this test copy's key/, JSON.stringify(params));
		}
		assert.deepEqual(await mayAnswer(client), { allowed: false, why: "this engine does not know which app it belongs to" }, "a wrong key changes nothing");
		assert.deepEqual(await answerer({ key }, client), {});
		assert.deepEqual(await mayAnswer(client), { allowed: true, why: "this connection gave the test copy's key" });
		assert.equal((await mayAnswer(standIn().client)).allowed, false, "another connection is still not the app's");
		const device = standIn(DEVICE).client;
		assert.deepEqual(await answerer({ key }, device), {});
		assert.deepEqual(await mayAnswer(device), { allowed: false, why: "this is a paired device's session, which is never the app" }, "a device's session is never the app's, with the key too");

		// One key an engine (#1117): a second call throws, and the first key, the one in the file, still answers.
		assert.throws(() => testCopyAnswerer((...parts) => said.push(parts)), /^Error: This engine's test copy key is made already$/);
		assert.equal(readFileSync(keyFile, "utf8").trim(), key, "the key file is the first key's");
		const another = standIn().client;
		assert.deepEqual(await answerer({ key }, another), {});
		assert.equal((await mayAnswer(another)).allowed, true, "and the first key still answers");
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(copyFolder, { recursive: true, force: true });
		rmSync(`${copyFolder}-aside`, { recursive: true, force: true });
	}
	step("a test copy's key: never through a link, written for the person alone, a wrong one refused, the right one making that connection alone the person's, never a device's, and one key an engine");
}

// ---- A real engine that knows no app: every request of the person's is refused, from its handler's door

/** Parameters that make `method` the person's (`personOnly`), among a few: a new conditional entry may need one more. */
const CANDIDATES: Record<string, unknown>[] = [{}, { confirmLimit: "a-reading" }, { on: true }, { model: { provider: "demo", modelId: "demo-1" } }];
/** The requests only a test copy's engine has (answers.ts, `ONLY_IN_TEST_COPIES`): this engine is none. */
const ONLY_IN_TEST_COPIES = ["test-copy.fillProject"];

{
	const home = mkdtempSync(join(work, "home-"));
	const env: NodeJS.ProcessEnv = { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-mayanswer-${process.pid}`) };
	const engine = spawn(process.execPath, [main], { env, stdio: ["ignore", "ignore", "inherit"] });
	engines.push(engine);
	const client = await EngineClient.connect(engine, home);
	try {
		assert.deepEqual(await client.call("connection.mayAnswer"), { mayAnswer: false, why: "this engine does not know which app it belongs to" });

		const swept: string[] = [];
		const unknown: string[] = [];
		const sweep = [...new Set(PERSON_REQUESTS)].map((method) => {
			const params = CANDIDATES.find((candidate) => personOnly(method, candidate) !== undefined);
			assert.ok(params !== undefined, `${method} is the person's with none of the parameters this test tries: add one to CANDIDATES`);
			return [method, params] as const;
		});
		// The two that are the person's by their parameters alone.
		sweep.push(["chat.continueWithAgent", { id: 1, cwd: "/" }], ["work.act", { action: "assign", confirmLimit: "a-reading" }]);
		for (const [method, params] of sweep) {
			const reason = personOnly(method, params)!;
			const error = await client.call(method, params).then(
				(result) => assert.fail(`${method} ${JSON.stringify(params)} reached its handler from a connection that is not the app's: ${JSON.stringify(result)}`),
				(error: Error) => error.message,
			);
			if (error === `Unknown method: ${method}`) unknown.push(method);
			else {
				assert.equal(error, reason, `${method} ${JSON.stringify(params)} is refused with personOnly's words, before its handler`);
				swept.push(method);
			}
		}
		assert.deepEqual(unknown, ONLY_IN_TEST_COPIES, "every request of the person's but a test copy's is one this engine has");
		assert.ok(swept.length > 100, `the sweep reached the lists (${swept.length})`);

		// The socket's other refusals, and an open request, as before the move.
		await assert.rejects(client.call("remote.attach", {}), (error: Error) => error.message === ONLY_FROM_THE_HELPER);
		await assert.rejects(client.call("not-a-request"), /^Error: Unknown method: not-a-request$/);
		await assert.rejects(client.call("test-copy.answerer", { key: "" }), /^Error: Unknown method: test-copy\.answerer$/);
		assert.equal((await client.call("engine.info")).pid, engine.pid, "an open request reaches its handler");
		step(`an engine that knows no app refuses each of the ${swept.length} requests of the person's, with personOnly's words, before its handler`);
	} finally {
		client.close();
		await stop(engine);
	}
}

// ---- An engine with a request in no list does not listen: the check is made before the socket opens

{
	const home = mkdtempSync(join(work, "unplaced-"));
	let errors = "";
	const engine = spawn(process.execPath, [main], { env: { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-mayanswer-${process.pid}`), PI2_UNPLACED_HANDLER: "mayanswer.unplaced" }, stdio: ["ignore", "ignore", "pipe"] });
	engines.push(engine);
	engine.stderr!.setEncoding("utf8").on("data", (text: string) => (errors += text));
	const code = await new Promise<number | null>((resolve) => engine.once("exit", resolve));
	assert.notEqual(code, 0, "the engine did not start");
	assert.match(errors, /mayanswer\.unplaced belongs to 0 device lists \(expected one\)/);
	assert.ok(!existsSync(join(home, "engine.sock")), "and never listened");
	step("an engine with a request in no list stops before it opens its socket");
}

// ---- A `__proto__` key filled into main.ts's table is an entry of it, not its prototype (#1131): the second security read
// of #1138 filled one in from a part by `Object.assign`, spelt `"__pro" + "to__"`, with a Proxy from another file that
// was then handed the table by every assignment after it. The engine's own `handlers[name] = …` for a test's request
// fills it as `Object.assign` does: with the table made with no prototype, the key is a request in no list, and the
// engine stops before it listens; made the old way, the key would set its prototype.

{
	const home = mkdtempSync(join(work, "proto-"));
	let errors = "";
	const engine = spawn(process.execPath, [main], { env: { ...process.env, PI2_HOME: home, PI2_KEYCHAIN_SERVICE: testKeychain(`dev.pi2.credentials.test-mayanswer-${process.pid}`), PI2_UNPLACED_HANDLER: "__proto__" }, stdio: ["ignore", "ignore", "pipe"] });
	engines.push(engine);
	engine.stderr!.setEncoding("utf8").on("data", (text: string) => (errors += text));
	const code = await new Promise<number | null>((resolve) => engine.once("exit", resolve));
	assert.notEqual(code, 0, "the engine did not start");
	assert.match(errors, /__proto__ belongs to 0 device lists \(expected one\)/, "the key is an entry of the table, not its prototype");
	assert.ok(!existsSync(join(home, "engine.sock")), "and never listened");
	step("a __proto__ key filled into the engine's table is an entry of it, placed in no list, and the engine stops before it listens: the table has no prototype to set");
}
