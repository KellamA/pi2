import assert from "node:assert/strict";
import { test } from "node:test";
import { bindToolSpec, parseToolSpec, type ToolCheckDefinition, type ToolSource, type ToolSpec } from "../src/toolchecks.ts";

const refusal = { name: "Error", message: "The tool or its configured server changed: allow it again." };
const draft = () => ({ serverId: "inbox", tool: "list", arguments: { query: "feedback", filters: [{ unread: true }] }, wakeForExisting: false });
const definition = () => ({
	description: "Find feedback", readOnly: true,
	inputSchema: {
		type: "object",
		properties: {
			query: { type: "string", minLength: 2 },
			filters: { type: "array", items: { type: "object", properties: { unread: { type: "boolean" } }, required: ["unread"] } },
		},
		required: ["query"],
	},
});
const catalogue = () => ({
	id: "inbox", transport: "stdio" as const, command: "/stand-in/mail", args: ["inbox"],
	tools: [{ name: "list", definition: definition() }, { name: "other", definition: definition() }],
});
const bind = (spec: ToolSpec = draft(), source: ToolSource = catalogue()) => bindToolSpec(spec, [spec.serverId], source);
const withSchema = (inputSchema: ToolCheckDefinition["inputSchema"]): ToolSource => ({
	...catalogue(), tools: [{ name: "list", definition: { ...definition(), inputSchema } }],
});

const cases: [string, () => unknown][] = [
	["extra field", () => ({ ...draft(), endpoint: "do not echo" })],
	["missing field", () => ({ serverId: "inbox", tool: "list", arguments: {}, replacement: false })],
	["wrong field", () => ({ ...draft(), wakeForExisting: "false" })],
	["empty server", () => ({ ...draft(), serverId: "" })],
	["empty tool", () => ({ ...draft(), tool: "" })],
	["inherited spec", () => Object.assign(Object.create({ inherited: true }), draft())],
	["nonobject arguments", () => ({ ...draft(), arguments: [] })],
	["non-JSON value", () => ({ ...draft(), arguments: { value: undefined } })],
	["nonfinite number", () => ({ ...draft(), arguments: { value: Infinity } })],
	["non-JSON object", () => ({ ...draft(), arguments: { value: new Date(0) } })],
	["accessor", () => ({ ...draft(), arguments: { get value() { return "not JSON data"; } } })],
	["hidden property", () => ({ ...draft(), arguments: { [Symbol("hidden")]: true } })],
	["sparse array", () => ({ ...draft(), arguments: { value: Array(1) } })],
	["array side property", () => ({ ...draft(), arguments: { value: Object.assign([true], { other: false }) } })],
	["interpolation", () => ({ ...draft(), arguments: { nested: [{ query: "${INBOX}" }] } })],
	["interpolated key", () => ({ ...draft(), arguments: { "{{inbox}}": "marker" } })],
	["secret reference", () => ({ ...draft(), arguments: { query: "secret://inbox/token" } })],
	["unreadable shape", () => new Proxy(draft(), { getPrototypeOf() { throw new Error("private parser diagnostic"); } })],
];
for (const [label, make] of cases) test(`rejects ${label}`, () => assert.throws(() => parseToolSpec(make()), refusal));

function nested(levels: number): ToolSpec["arguments"][string] {
	return Array.from({ length: levels - 1 }).reduce<ToolSpec["arguments"][string]>((value) => [value], "leaf");
}

test("depth bound counts object and array containers", () => {
	const spec = { ...draft(), arguments: { query: nested(8) } };
	assert.deepEqual(parseToolSpec(spec), spec);
	assert.throws(() => parseToolSpec({ ...spec, arguments: { query: nested(9) } }), refusal);
});

test("byte bound includes JSON syntax and UTF-8 bytes", () => {
	const spec = { ...draft(), arguments: { q: "é".repeat(8188) } }; // 16,376 string bytes and 8 JSON bytes.
	assert.equal(Buffer.byteLength(JSON.stringify(spec.arguments)), 16_384);
	assert.deepEqual(parseToolSpec(spec), spec);
	assert.throws(() => parseToolSpec({ ...spec, arguments: { q: spec.arguments.q + "e" } }), refusal);
	assert.throws(() => parseToolSpec({ ...spec, arguments: { q: spec.arguments.q + "\n" } }), refusal);
});

test("parsed arguments detach without rewriting literal text", () => {
	const spec = draft();
	spec.arguments.query = " feedback \n";
	const parsed = parseToolSpec(spec);
	spec.arguments.filters[0]!.unread = false;
	assert.deepEqual(parsed.arguments, { query: " feedback \n", filters: [{ unread: true }] });
});

test("requires the configured server to be assigned to the lead", () => {
	assert.throws(() => bindToolSpec(draft(), ["elsewhere"], catalogue()), refusal);
});
test("requires the source itself to match the selected server", () => {
	assert.throws(() => bind(draft(), { ...catalogue(), id: "elsewhere" }), refusal);
});
test("an incomplete configured endpoint is refused", () => {
	assert.throws(() => bind(draft(), { ...catalogue(), command: "" }), refusal);
	assert.throws(() => bind(draft(), { ...catalogue(), args: [1] } as unknown as ToolSource), refusal);
	assert.throws(() => bind(draft(), { id: "inbox", tools: catalogue().tools, transport: "http", url: "" }), refusal);
});
test("missing tool is refused", () => assert.throws(() => bind({ ...draft(), tool: "missing" }), refusal));
test("ambiguous tool is refused", () => {
	const source = catalogue();
	source.tools.push(source.tools[0]!);
	assert.throws(() => bind(draft(), source), refusal);
});

test("unknown fields are refused at the root and inside arrays", () => {
	const spec = draft();
	assert.throws(() => bindToolSpec({ ...spec, arguments: { ...spec.arguments, surprise: "not declared" } }, ["inbox"], catalogue()), refusal);
	assert.throws(() => bindToolSpec({ ...spec, arguments: { query: "ok", filters: [{ unread: true, surprise: false }] } }, ["inbox"], catalogue()), refusal);
});

test("no coercion, defaults, or ignored constraints", () => {
	const spec = draft();
	const invalid: ToolSpec["arguments"][] = [{}, { query: 12 }, { query: "x" }, { query: "ok", filters: [{}] }, { query: "ok", filters: [{ unread: "false" }] }];
	for (const args of invalid) assert.throws(() => bind({ ...spec, arguments: args }), refusal);
	const source = withSchema({ type: "object", properties: { query: { type: "string", default: "default" } }, required: ["query"] });
	assert.throws(() => bind({ ...spec, arguments: {} }, source), refusal);
});

test("binding rechecks a purported ToolSpec", () => {
	assert.throws(() => bind({ ...draft(), wakeForExisting: "not a boolean" } as unknown as ToolSpec), refusal);
});

test("malformed and unsupported schemas fail closed", () => {
	const unsupported: [ToolCheckDefinition["inputSchema"], ToolSpec["arguments"]][] = [
		[{ type: "array", items: { type: "string" } }, {}],
		[{ type: "object", properties: { query: { type: "string", minLength: "bad" } } }, { query: "ok" }],
		[{ type: "object", properties: { query: { type: "string", pattern: "^no match$" } } }, { query: "ok" }],
		[{ type: "object", properties: { query: { $ref: "https://invalid.example/schema" } } }, { query: "ok" }],
		[{ type: "object", $schema: "https://invalid.example/dialect" }, {}],
		[{ type: "object", properties: { filters: { type: "array" } } }, { filters: [{}] }],
	];
	for (const [schema, args] of unsupported) assert.throws(() => bind({ ...draft(), arguments: args }, withSchema(schema)), refusal);
});

test("non-JSON or unreadable definition is not replaced by a default", () => {
	const invalid = { ...definition(), readOnly: "true" } as unknown as ToolCheckDefinition;
	assert.throws(() => bind(draft(), { ...catalogue(), tools: [{ name: "list", definition: invalid }] }), refusal);
	assert.throws(() => bind({ ...draft(), arguments: {} }, withSchema({ type: "object", description: nested(33) })), refusal);
	const unreadable = { ...catalogue(), get tools(): never { throw new Error("private server diagnostic"); } };
	assert.throws(() => bind(draft(), unreadable), refusal);
});

test("an open declaration still does not name any extra fields", () => {
	const source = withSchema({ type: "object", additionalProperties: true });
	assert.deepEqual(bind({ ...draft(), arguments: {} }, source).arguments, {});
	assert.throws(() => bind({ ...draft(), arguments: { unexpected: true } }, source), refusal);
});

test("each approved fact independently moves the digest", () => {
	const original = bind().digest;
	const spec = draft();
	const source = catalogue();
	assert.notEqual(bind({ ...spec, serverId: "other" }, { ...source, id: "other" }).digest, original, "server id");
	assert.notEqual(bind(spec, { ...source, command: "/stand-in/other" }).digest, original, "configured command");
	assert.notEqual(bind(spec, { ...source, args: ["other"] }).digest, original, "configured command arguments");
	assert.notEqual(bind({ ...spec, tool: "other" }, source).digest, original, "tool name");
	source.tools[0]!.definition.inputSchema.properties.query.minLength = 3;
	assert.notEqual(bind(spec, source).digest, original, "declared schema");
	assert.notEqual(bind({ ...spec, arguments: { ...spec.arguments, query: "feedback " } }).digest, original, "literal arguments");
	const http = { id: source.id, tools: catalogue().tools, transport: "http" as const, url: "https://test.invalid/one" };
	assert.notEqual(bind(spec, { ...http, url: "https://test.invalid/two" }).digest, bind(spec, http).digest, "configured address");
});

function reversed<T>(value: T): T {
	return JSON.parse(JSON.stringify(value, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value).reverse()) : value)) as T;
}

test("key order and a new connection alone do not move the binding", () => {
	const old = { ...catalogue(), connection: "first" };
	const replacement = { ...catalogue(), connection: "second" };
	assert.equal(bind(draft(), old).digest, bind(draft(), replacement).digest);
	assert.equal(bind(reversed(draft()), old).digest, bind(draft(), old).digest);
	assert.equal(bind(draft(), reversed(old)).digest, bind(draft(), old).digest);
});

test("canonically equivalent Unicode spellings are still distinct keys", () => {
	const source = withSchema({ type: "object", properties: { "é": { type: "number" }, "e\u0301": { type: "number" } } });
	const spec = { ...draft(), arguments: { "é": 1, "e\u0301": 2 } };
	assert.equal(bind(reversed(spec), source).digest, bind(spec, source).digest);
	assert.notEqual(bind({ ...spec, arguments: { "é": 2, "e\u0301": 1 } }, source).digest, bind(spec, source).digest);
});

test("bound data is detached, deeply frozen, and contains only the card fields", () => {
	const source = catalogue();
	const spec = draft();
	const bound = bind(spec, source);
	source.tools[0]!.definition.inputSchema.properties.query.minLength = 3;
	spec.arguments.filters[0]!.unread = false;
	assert.deepEqual(bound.definition, definition());
	assert.deepEqual(bound.arguments, draft().arguments);
	assert.deepEqual(Object.keys(bound).sort(), ["arguments", "definition", "digest"]);
	const schema = bound.definition.inputSchema as unknown as ReturnType<typeof definition>["inputSchema"];
	assert.throws(() => { schema.properties.query.minLength = 30; }, TypeError);
	const args = bound.arguments as unknown as ReturnType<typeof draft>["arguments"];
	assert.throws(() => { args.filters[0]!.unread = false; }, TypeError);
});
