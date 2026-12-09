// Ownership (projects.md 15.6). Both checks use facts from the caller's commit, not a cached answer.

/** A canonical absolute real path, a checkout family's identity, and the linked worktree's identity if in one. */
export type ClaimFolder = { path: string; checkout: string; linkedWorktree?: string };

/** For a team, `above` is the effective folder of the team above, or the project's under the top. */
export type FolderClaimant = { kind: "project" } | { kind: "team"; above: ClaimFolder };

/** Unavailable readings do not need a real path or checkout facts. */
export type FolderCandidate =
	| { status: "missing" | "unstable" | "app-owned" }
	| (ClaimFolder & { status: "available"; by: FolderClaimant });

/** Another owner's explicit folder: projects not deleted and live teams only, never inherited folders. */
export type ExplicitFolderClaim = ClaimFolder & (
	| { kind: "project" }
	| { kind: "team"; relation: "above" | "below" | "beside" }
);

const unavailable = "Choose a folder that exists and is available to pi².";
const projectFolder = "That folder belongs to a project. Use Join as a Team to move it.";
const teamFolder = "That folder is already used by a team, or overlaps a team beside it. Choose another folder.";
const checkoutFolder = "That checkout already has a folder here. Choose a subfolder or another repository.";

const segments = (path: string): string[] => path === "/" ? [] : path.slice(1).split("/");
const isCanonical = (path: string): boolean =>
	path.startsWith("/") && segments(path).every((part) => part !== "" && part !== "." && part !== "..");

function strictlyInside(path: string, folder: string): boolean {
	const child = segments(path), parent = segments(folder);
	return parent.length < child.length && parent.every((part, i) => part === child[i]);
}

// See the hand-over in PR #1553 for what the writing caller must still check.
/** Check folder ownership and placement without resolving paths or looking up a checkout. */
export function checkFolderClaim(candidate: FolderCandidate, claims: readonly ExplicitFolderClaim[]):
	"ok" | typeof unavailable | typeof projectFolder | typeof teamFolder | typeof checkoutFolder {
	if (candidate.status !== "available") return unavailable;
	const { path, checkout, linkedWorktree, by } = candidate;
	if (!isCanonical(path) || (by.kind === "team" && !isCanonical(by.above.path))) return unavailable;
	if (claims.some((claim) => claim.kind === "project" && path === claim.path)) return projectFolder;
	if (claims.some((claim) => claim.kind === "team" && (path === claim.path || (
		claim.relation === "beside" && (strictlyInside(path, claim.path) || strictlyInside(claim.path, path))
	)))) return teamFolder;
	// Check both directions: choosing the linked worktree first must not admit a second worktree later.
	if (claims.some((claim) => checkout === claim.checkout && linkedWorktree !== claim.linkedWorktree)) return checkoutFolder;
	if (by.kind === "team" && checkout === by.above.checkout && !strictlyInside(path, by.above.path)) return checkoutFolder;
	return "ok";
}

/** Stable GitHub repository id and its owner/name as read, without requiring pre-normalized case. */
export type ClaimRepository = { id: string; name: string };

/** Only a new explicit GitHub list is a claim; `none` includes inheritance, detachment and removal. */
export type RepositoryCandidate =
	| { kind: "none" }
	| { kind: "project"; repo: ClaimRepository }
	| { kind: "team"; repo: ClaimRepository; folderRepositoryId: string | null };

const listMismatch = "The team's folder and work list must belong to the same repository.";
const duplicateList = "That repository already has a work list. Use the list above or choose another repository.";

// See the hand-over in PR #1553 for what the writing caller must still check.
/** The other active explicit GitHub lists are claims, including those of projects not deleted. */
export function checkRepositoryClaim(candidate: RepositoryCandidate, claims: readonly ClaimRepository[]):
	"ok" | typeof listMismatch | typeof duplicateList {
	if (candidate.kind === "none") return "ok";
	const { repo } = candidate;
	if (candidate.kind === "team" && candidate.folderRepositoryId !== repo.id) return listMismatch;
	const name = repo.name.toLowerCase();
	if (claims.some((claim) => claim.id === repo.id || claim.name.toLowerCase() === name)) return duplicateList;
	return "ok";
}
