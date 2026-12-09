// Tool checks (15.8): literal specs and stable approval data. Nothing here can open a connection or call a tool.
import { createHash } from "node:crypto";
import type { JsonObject } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";

export type ToolSpec = { serverId: string; tool: string; arguments: JsonObject; wakeForExisting: boolean };
export type ToolCheckDefinition = { description: string; readOnly: boolean; inputSchema: JsonObject };
export type ToolSource = {
	id: string;
	tools: readonly { name: string; definition: ToolCheckDefinition }[];
} & ({ transport: "stdio"; command: string; args?: readonly string[] } | { transport: "http"; url: string });
type FrozenJson = string | number | boolean | null | readonly FrozenJson[] | FrozenObject;
type FrozenObject = { readonly [key: string]: FrozenJson };
export type BoundToolSpec = Readonly<{
	digest: string;
	definition: Readonly<Omit<ToolCheckDefinition, "inputSchema"> & { inputSchema: FrozenObject }>;
	arguments: FrozenObject;
}>;

type Json = JsonObject[string];
const ARG_BYTES = 16 * 1024;
const ARG_LEVELS = 8;
const REFERENCE = /\$(?:\{|\(|[a-z_])|\{\{|\b(?:secret|vault):\/\//i;
const refused = (): never => { throw new Error("The tool or its configured server changed: allow it again."); };

function plain(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function ownData(value: object, key: string): unknown {
	const field = Object.getOwnPropertyDescriptor(value, key);
	return field?.enumerable && Object.hasOwn(field, "value") ? field.value : refused();
}

/** Read only JSON data, ordering keys by code unit, not by the Mac's locale. The root object is level one. */
function snapshotJson(value: unknown, levels: number, bytes = Infinity, literal = false): Json {
	function take(count: number) {
		bytes -= count;
		if (bytes < 0) refused();
	}
	function text(value: string) {
		if (literal && REFERENCE.test(value)) refused();
		if (value.length > bytes) refused();
		take(Buffer.byteLength(JSON.stringify(value)));
	}
	function visit(value: unknown, remaining: number): Json {
		if (typeof value === "string") { text(value); return value; }
		if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
			take(JSON.stringify(value).length);
			return value;
		}
		if (remaining === 0) refused();
		if (Array.isArray(value)) {
			// Brackets and commas already set a lower bound before allocating the copy.
			take(2 + Math.max(0, value.length - 1));
			if (Reflect.ownKeys(value).length !== value.length + 1) refused();
			return Array.from({ length: value.length }, (_, i) => visit(ownData(value, String(i)), remaining - 1));
		}
		if (!plain(value)) return refused();
		const keys = Object.keys(value).sort();
		if (Reflect.ownKeys(value).length !== keys.length) refused();
		take(2 + keys.length + Math.max(0, keys.length - 1)); // Braces, colons and commas.
		return Object.fromEntries(keys.map((key) => {
			text(key);
			return [key, visit(ownData(value, key), remaining - 1)];
		}));
	}
	return visit(value, levels);
}

function parse(raw: unknown): ToolSpec {
	const keys = ["serverId", "tool", "arguments", "wakeForExisting"] as const;
	if (!plain(raw) || Reflect.ownKeys(raw).length !== keys.length) return refused();
	const [serverId, tool, args, wakeForExisting] = keys.map((key) => ownData(raw, key));
	if (typeof serverId !== "string" || !serverId || typeof tool !== "string" || !tool || typeof wakeForExisting !== "boolean" || !plain(args)) return refused();
	return { serverId, tool, arguments: snapshotJson(args, ARG_LEVELS, ARG_BYTES, true) as JsonObject, wakeForExisting };
}

export function parseToolSpec(raw: unknown): ToolSpec {
	try { return parse(raw); } catch { return refused(); }
}

const notes = new Set(["title", "description", "default", "examples", "format", "readOnly", "writeOnly", "deprecated", "$comment"]);
const dialects = new Set(["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2020-12/schema"]);
const lengths = new Set(["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]);
const numbers = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);

/** Validate a closed subset of JSON Schema. Do not silently ignore keywords the validator cannot enforce. */
function checkingSchema(schema: Json): JsonObject {
	if (!plain(schema)) return refused();
	const { type } = schema;
	if (typeof type !== "string" || !["object", "array", "string", "boolean", "null", "number", "integer"].includes(type)) return refused();
	const closed: JsonObject = { type };
	for (const [key, value] of Object.entries(schema) as [string, Json][]) {
		if (key === "type" || notes.has(key) || (key === "$schema" && typeof value === "string" && dialects.has(value))) continue;
		if (type === "object" && key === "properties" && plain(value)) {
			closed.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, checkingSchema(child as Json)]));
		} else if (type === "object" && key === "additionalProperties" && typeof value === "boolean") {
			// A literal check takes only named fields, even when the declaration normally permits extras.
			continue;
		} else if (type === "object" && key === "required" && Array.isArray(value) && value.every((name) => typeof name === "string")) {
			closed.required = value;
		} else if (type === "array" && key === "items") {
			closed.items = checkingSchema(value);
		} else if (key === "const" || (key === "enum" && Array.isArray(value) && value.length > 0) ||
			(lengths.has(key) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
			(numbers.has(key) && typeof value === "number" && (key !== "multipleOf" || value > 0)) ||
			(key === "uniqueItems" && typeof value === "boolean")) {
			closed[key] = value;
		} else return refused();
	}
	if (type === "object") closed.additionalProperties = false;
	if (type === "array" && closed.items === undefined) return refused();
	return closed;
}

function configuredTarget(source: ToolSource): Json {
	if (source.transport === "http" && typeof source.url === "string" && source.url) return ["http", source.url];
	if (source.transport === "stdio" && typeof source.command === "string" && source.command) {
		const args = source.args === undefined ? [] : source.args;
		if (Array.isArray(args)) {
			const argv = [...args];
			if (argv.every((arg) => typeof arg === "string")) return ["stdio", source.command, argv];
		}
	}
	return refused();
}

function freeze<T>(value: T): Readonly<T> {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

export function bindToolSpec(spec: ToolSpec, leadServers: readonly string[], source: ToolSource): BoundToolSpec {
	try {
		const { serverId, tool, arguments: args } = parse(spec);
		if (serverId !== source.id || !leadServers.includes(serverId)) return refused();
		const matches = source.tools.filter(({ name }) => name === tool);
		if (matches.length !== 1) return refused();
		const { description, readOnly, inputSchema } = matches[0]!.definition;
		if (typeof description !== "string" || typeof readOnly !== "boolean") return refused();
		const schema = snapshotJson(inputSchema, 32);
		if (!plain(schema) || schema.type !== "object" || !compile(checkingSchema(schema as JsonObject)).check(args)) return refused();
		const target = configuredTarget(source);
		const digest = createHash("sha256").update(JSON.stringify([serverId, target, tool, schema, args])).digest("hex");
		return freeze({ digest, definition: { description, readOnly, inputSchema: schema as JsonObject }, arguments: args });
	} catch { return refused(); }
}
