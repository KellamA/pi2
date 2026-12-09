// Tool checks (15.8): literal specs and stable approval data. Nothing here can open a connection or call a tool.
import { createHash } from "node:crypto";
import { types } from "node:util";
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
	wakeForExisting: boolean;
}>;

type Json = JsonObject[string];
const ARG_BYTES = 16 * 1024;
const ARG_LEVELS = 8;
const SHAPE = "Use only the server, the tool, its arguments and whether to wake for what is already there.";
const BOUNDS = "A tool check's arguments must be a JSON object of at most 16 KiB and 8 levels.";
const INPUT = "These arguments do not fit the tool's declared input.";
const CHANGED = "The tool or its configured server changed: allow it again.";
const refused = (message = INPUT): never => { throw new Error(message); };

class ProxyInput extends Error {}

function rejectProxy(value: unknown): void {
	if (types.isProxy(value)) throw new ProxyInput(SHAPE);
}

function plain(value: unknown): value is Record<string, unknown> {
	rejectProxy(value);
	if (value === null || typeof value !== "object") return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function ownData(value: object, key: string): unknown {
	const field = Object.getOwnPropertyDescriptor(value, key);
	return field?.enumerable && Object.hasOwn(field, "value") ? field.value : refused(SHAPE);
}

/** Read only JSON data, ordering keys by code unit, not by the Mac's locale. The root object is level one. */
function snapshotJson(value: unknown, levels: number, bytes = Infinity): Json {
	function take(count: number) {
		bytes -= count;
		if (bytes < 0) refused(BOUNDS);
	}
	function text(value: string) {
		if (value.length > bytes) refused(BOUNDS);
		take(Buffer.byteLength(JSON.stringify(value)));
	}
	function visit(value: unknown, remaining: number): Json {
		rejectProxy(value);
		if (typeof value === "string") { text(value); return value; }
		if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
			take(JSON.stringify(value).length);
			return value;
		}
		if (remaining === 0 && value !== null && typeof value === "object") refused(BOUNDS);
		if (Array.isArray(value)) {
			// Brackets and commas already set a lower bound before allocating the copy.
			take(2 + Math.max(0, value.length - 1));
			if (Reflect.ownKeys(value).length !== value.length + 1) refused(SHAPE);
			return Array.from({ length: value.length }, (_, i) => visit(ownData(value, String(i)), remaining - 1));
		}
		if (!plain(value)) return refused(SHAPE);
		const keys = Object.keys(value).sort();
		if (Reflect.ownKeys(value).length !== keys.length) refused(SHAPE);
		take(2 + keys.length + Math.max(0, keys.length - 1)); // Braces, colons and commas.
		return Object.fromEntries(keys.map((key) => {
			text(key);
			return [key, visit(ownData(value, key), remaining - 1)];
		}));
	}
	return visit(value, levels);
}

/** Arguments are decoded request data. Nothing is interpolated, ever. */
export function parseToolSpec(raw: unknown): ToolSpec {
	const keys = ["serverId", "tool", "arguments", "wakeForExisting"] as const;
	if (!plain(raw) || Reflect.ownKeys(raw).length !== keys.length) return refused(SHAPE);
	const [serverId, tool, args, wakeForExisting] = keys.map((key) => ownData(raw, key));
	if (typeof serverId !== "string" || !serverId || typeof tool !== "string" || !tool || typeof wakeForExisting !== "boolean" || !plain(args)) return refused(SHAPE);
	return { serverId, tool, arguments: snapshotJson(args, ARG_LEVELS, ARG_BYTES) as JsonObject, wakeForExisting };
}

const notes = new Set(["title", "description", "default", "examples", "format", "readOnly", "writeOnly", "deprecated", "$comment"]);
const dialects = new Set(["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2020-12/schema"]);
const lengths = new Set(["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"]);
const numbers = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);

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
			(numbers.has(key) && typeof value === "number") ||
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

export function bindToolSpec(spec: ToolSpec, leadServers: readonly string[], source: ToolSource, use: "draft" | "stored" = "draft"): BoundToolSpec {
	const { serverId, tool, arguments: args, wakeForExisting } = parseToolSpec(spec);
	let draftRefusal = "Unknown server.";
	try {
		if (serverId !== source.id || !leadServers.includes(serverId)) return refused();
		const target = configuredTarget(source);
		draftRefusal = "This tool server does not offer that tool now.";
		const matches = source.tools.filter(({ name }) => name === tool);
		if (matches.length !== 1) return refused();
		draftRefusal = INPUT;
		const { description, readOnly, inputSchema } = matches[0]!.definition;
		if (typeof description !== "string" || typeof readOnly !== "boolean") return refused();
		const schema = snapshotJson(inputSchema, 32);
		if (!plain(schema) || schema.type !== "object" || !compile(checkingSchema(schema as JsonObject)).check(args)) return refused();
		const digest = createHash("sha256").update(JSON.stringify([serverId, target, tool, schema, args])).digest("hex");
		return freeze({ digest, definition: { description, readOnly, inputSchema: schema as JsonObject }, arguments: args, wakeForExisting });
	} catch (error) {
		if (error instanceof ProxyInput) throw error;
		return refused(use === "stored" ? CHANGED : draftRefusal);
	}
}
