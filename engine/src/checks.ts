import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { types } from "node:util";

export type CommandSpec = { command: string; variables: string[]; when: "nonempty" | "changed" };
export type DeviceCommandSpec = { when: CommandSpec["when"]; variableCount: number };

type DirectoryIdentity = Readonly<{ realPath: string; dev: bigint; ino: bigint }>;
export type CommandIdentity = Readonly<{
	lead: string;
	// Resolved and statted by the caller; null if the effective folder could not be established.
	directory: DirectoryIdentity | null;
	// Opaque stored revisions (including for unset names), never values or digests of values.
	variableRevisions: ReadonlyMap<string, string>;
}>;
export type CommandBinding = Readonly<{
	digest: string;
	handle: Readonly<{
		spec: Readonly<Omit<CommandSpec, "variables"> & { variables: readonly string[] }>;
		lead: string;
		directory: DirectoryIdentity;
		variableRevisions: readonly Readonly<{ name: string; revision: string }>[];
	}>;
}>;

/** Parse a command spec from decoded request data (15.8). The catalogue is the lead's names, whether set or not. */
export function parseCommandSpec(input: unknown, leadNames: ReadonlySet<string>): CommandSpec {
	const badSpec = "Use only the command, its wake condition and its selected variables.";
	if (input === null || typeof input !== "object" || types.isProxy(input)) throw new Error(badSpec);
	const prototype: unknown = Object.getPrototypeOf(input);
	if (prototype !== Object.prototype && prototype !== null) throw new Error(badSpec);
	if (Reflect.ownKeys(input).some((key) => key !== "command" && key !== "when" && key !== "variables")) throw new Error(badSpec);
	const command: unknown = Object.getOwnPropertyDescriptor(input, "command")?.value;
	const when: unknown = Object.getOwnPropertyDescriptor(input, "when")?.value;
	const chosen = Object.getOwnPropertyDescriptor(input, "variables");
	const selection: unknown = chosen === undefined ? [] : chosen.value;
	if (types.isProxy(selection)) throw new Error(badSpec);
	if (typeof command !== "string" || command.length === 0 || command.length > 20_000)
		throw new Error("A check's command must be 1 to 20,000 characters.");
	// Do not approve text that the launcher cannot pass through unchanged.
	if (command.includes("\0") || /[\uD800-\uDFFF]/u.test(command)) throw new Error("A check's command must be valid text with no NUL characters.");
	if (when !== "nonempty" && when !== "changed") throw new Error("Choose whether the check wakes on nonempty or changed output.");
	const badSelection = "Choose at most 32 distinct variable names from this lead.";
	if (!Array.isArray(selection) || selection.length > 32) throw new Error(badSelection);
	const names = new Set<string>();
	for (let index = 0; index < selection.length; index++) {
		const name: unknown = Object.getOwnPropertyDescriptor(selection, String(index))?.value;
		if (typeof name !== "string" || names.has(name) || !leadNames.has(name)) throw new Error(badSelection);
		names.add(name);
	}
	return { command, variables: [...names], when };
}

/** Bind a parsed spec to an identity snapshot, without resolving a path or obtaining any variable values. */
export function bindCommand(spec: CommandSpec, identity: CommandIdentity): CommandBinding {
	const changed = "This check no longer fits its folder or variables: edit it, then allow it again.";
	const { directory, lead } = identity;
	if (directory == null || typeof lead !== "string" || lead.length === 0) throw new Error(changed);
	const { realPath, dev, ino } = directory;
	if (typeof realPath !== "string" || !isAbsolute(realPath) || realPath.includes("\0") ||
		typeof dev !== "bigint" || dev < 0n || typeof ino !== "bigint" || ino <= 0n) throw new Error(changed);
	const { command, when } = spec;
	const variables = Object.freeze([...spec.variables]);
	const variableRevisions = Object.freeze(variables.map((name) => {
		const revision = identity.variableRevisions.get(name);
		if (typeof revision !== "string" || revision.length === 0) throw new Error(changed);
		return Object.freeze({ name, revision });
	}));
	// A tuple preserves exact spec order and avoids rounding a filesystem's bigint device/inode identifiers.
	const digest = createHash("sha256").update(JSON.stringify([
		"pi2.command.v1", command, when, lead, realPath, dev.toString(), ino.toString(),
		variableRevisions.map(({ name, revision }) => [name, revision]),
	])).digest("hex");
	return Object.freeze({ digest, handle: Object.freeze({
		spec: Object.freeze({ command, when, variables }), lead, directory: Object.freeze({ realPath, dev, ino }), variableRevisions,
	}) });
}

/** A row is not an approval card. Keep only the two fields a device is allowed to read here. */
export function commandForDevice(spec: CommandSpec): DeviceCommandSpec {
	return { when: spec.when, variableCount: spec.variables.length };
}
