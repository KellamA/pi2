import assert from "node:assert/strict";
import { test } from "node:test";
import {
	checkFolderClaim, checkRepositoryClaim, type ExplicitFolderClaim, type FolderCandidate, type FolderClaimant,
} from "../src/teamclaims.ts";

const unavailable = "Choose a folder that exists and is available to pi².";
const projectFolder = "That folder belongs to a project. Use Join as a Team to move it.";
const teamFolder = "That folder is already used by a team, or overlaps a team beside it. Choose another folder.";
const checkoutFolder = "That checkout already has a folder here. Choose a subfolder or another repository.";
const mismatch = "The team's folder and work list must belong to the same repository.";
const duplicate = "That repository already has a work list. Use the list above or choose another repository.";

const folder = (path: string, checkout = "one", linkedWorktree?: string) => ({ path, checkout, linkedWorktree });
const project: FolderClaimant = { kind: "project" };
const team: FolderClaimant = { kind: "team", above: folder("/a/b") };
const candidate = (by: FolderClaimant, site = folder("/a/b")) => ({ ...site, status: "available", by }) as const;
const main: ExplicitFolderClaim = { kind: "project", ...folder("/a/b") };
const peer = (path: string): ExplicitFolderClaim => ({ kind: "team", relation: "beside", ...folder(path) });
const linked = folder("/linked", "one", "first");
const linkedClaim: ExplicitFolderClaim = { kind: "project", ...linked };

for (const status of ["missing", "unstable", "app-owned"] as const) {
	test(`folder availability wins for ${status}`, () => {
		assert.equal(checkFolderClaim({ status }, []), unavailable);
		const reading: FolderCandidate = { ...candidate(team, linked), status };
		assert.equal(checkFolderClaim(reading, [main, linkedClaim, peer(linked.path)]), unavailable);
	});
}

for (const [form, path] of [
	["relative", "ab/c"], ["trailing slash", "/a/b/"], ["empty segment", "/a//b"],
	["dot segment", "/a/./b"], ["dot-dot segment", "/a/../b"],
] as const) {
	test(`noncanonical path is unavailable before other refusals: ${form}`, () => {
		assert.equal(checkFolderClaim(candidate(project, folder(path)), [linkedClaim]), unavailable);
		const by: FolderClaimant = { kind: "team", above: folder(path) };
		assert.equal(checkFolderClaim(candidate(by), [main]), unavailable);
	});
}

test("exact project claims come before team and checkout conflicts", () => {
	assert.equal(checkFolderClaim(candidate(team), [peer("/a/b/child"), linkedClaim, main]), projectFolder);
	assert.equal(checkFolderClaim(candidate(project), [main]), projectFolder);
});

test("exact team claims include ancestors and descendants and apply to projects too", () => {
	for (const relation of ["above", "below", "beside"] as const) {
		const claim = { kind: "team", relation, ...folder("/a/b") } as const;
		assert.equal(checkFolderClaim(candidate(team), [linkedClaim, claim]), teamFolder);
		assert.equal(checkFolderClaim(candidate(project), [claim]), teamFolder);
	}
});

test("either direction of peer overlap is refused before a checkout conflict", () => {
	assert.equal(checkFolderClaim(candidate(team, folder("/a/b/sub/deep")), [linkedClaim, peer("/a/b/sub")]), teamFolder);
	assert.equal(checkFolderClaim(candidate(team, folder("/a/b/sub")), [linkedClaim, peer("/a/b/sub/deep")]), teamFolder);
});

test("a project cannot overlap a team beside it without being equal", () => {
	assert.equal(checkFolderClaim(candidate(project, folder("/a/b/area")), [peer("/a/b/area/child")]), teamFolder);
});

test("ancestral overlap is allowed; subfolders never claim the whole checkout", () => {
	const parent = { kind: "team", relation: "above", ...folder("/a/b/area") } as const;
	const child = { kind: "team", relation: "below", ...folder("/a/b/area/c/d") } as const;
	assert.equal(checkFolderClaim(candidate(team, folder("/a/b/area/c")), [main, parent, child]), "ok");
	assert.equal(checkFolderClaim(candidate(project, folder("/a")), [main, child]), "ok");
});

test("common text at the end of a segment is not peer overlap", () => {
	assert.equal(checkFolderClaim(candidate(team, folder("/a/b/apix")), [main, peer("/a/b/api")]), "ok");
	assert.equal(checkFolderClaim(candidate(team, folder("/a/b/api")), [main, peer("/a/b/apix")]), "ok");
});

test("placement needs a strict descendant in the same checkout", () => {
	assert.equal(checkFolderClaim(candidate(team, folder("/a/b")), []), checkoutFolder);
	assert.equal(checkFolderClaim(candidate(team, folder("/a")), []), checkoutFolder);
	assert.equal(checkFolderClaim(candidate(team, folder("/a/bc")), []), checkoutFolder);
	assert.equal(checkFolderClaim(candidate(project, folder("/a/bc")), [main]), "ok");
	assert.equal(checkFolderClaim(candidate(team, folder("/elsewhere", "two")), [main]), "ok");
	const atRoot: FolderClaimant = { kind: "team", above: folder("/") };
	assert.equal(checkFolderClaim(candidate(atRoot, folder("/child")), []), "ok");
	assert.equal(checkFolderClaim(candidate(atRoot, folder("/")), []), checkoutFolder);
});

test("one linked worktree cannot be a second checkout claim in either order", () => {
	assert.equal(checkFolderClaim(candidate(team, linked), [main]), checkoutFolder);
	assert.equal(checkFolderClaim(candidate(project), [linkedClaim]), checkoutFolder);
	// An accidentally nested linked worktree still differs from a subfolder of the same worktree.
	assert.equal(checkFolderClaim(candidate(team, folder("/a/b/linked", "one", "first")), [main]), checkoutFolder);
	assert.equal(checkFolderClaim(candidate(project, folder("/second", "one", "second")), [linkedClaim]), checkoutFolder);
	assert.equal(checkFolderClaim(candidate(project, folder("/linked/sub", "one", "first")), [linkedClaim]), "ok");
	assert.equal(checkFolderClaim(candidate(team, folder("/second", "two", "second")), [main]), "ok");
	assert.equal(checkFolderClaim(candidate(project, linked), []), "ok");
});

test("a team's claim rules out another worktree of its checkout", () => {
	assert.equal(checkFolderClaim(candidate(project, linked), [peer("/a/b")]), checkoutFolder);
});

test("a team outside its parent's folder fails placement even in a linked worktree", () => {
	const above = folder("/linked/parent", "one", "first");
	const site = folder("/linked/sibling", "one", "first");
	assert.equal(checkFolderClaim(candidate({ kind: "team", above }, site), [
		{ kind: "team", relation: "above", ...above },
	]), checkoutFolder);
});

const repo = { id: "100", name: "Owner/Name" };
const other = { id: "200", name: "Elsewhere/Other" };
const teamList = (folderRepositoryId: string | null) => ({ kind: "team", repo, folderRepositoryId }) as const;
const projectList = { kind: "project", repo } as const;

test("a team's folder mismatch comes before a duplicate", () => {
	assert.equal(checkRepositoryClaim(teamList(other.id), [repo]), mismatch);
	assert.equal(checkRepositoryClaim(teamList(null), []), mismatch);
	assert.equal(checkRepositoryClaim(teamList(repo.id), []), "ok");
	assert.equal(checkRepositoryClaim(teamList(repo.id), [repo]), duplicate);
});

test("each repository identity is checked; renames and case do not get second lists", () => {
	assert.equal(checkRepositoryClaim(projectList, [{ id: repo.id, name: "NewOwner/NewName" }]), duplicate);
	assert.equal(checkRepositoryClaim(projectList, [{ id: other.id, name: "OWNER/name" }]), duplicate);
	assert.equal(checkRepositoryClaim(projectList, [other]), "ok");
});

test("inheritance, detachment and removal are no claim", () => {
	assert.equal(checkRepositoryClaim({ kind: "none" }, [repo]), "ok");
});
