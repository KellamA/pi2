// The unwired GitHub source for work-list wake-ups (projects.md 15.8).
import type { Tx } from "@earendil-works/pi-durable";
import { type GithubListSite, githubWorkSiteDigestIn, readGithubWorkSnapshot, resolveGithubListIn } from "./github.ts";
import { listOwner } from "./teams.ts";
import { checkTeamWorkIn } from "./teamworkpolicy.ts";
import { type WakeTarget, wakeTargetIn } from "./wakeadmission.ts";
import { WakeKindRefusal } from "./wakeups.ts";
import { commitWakes } from "./wakes.ts";
import type { WorkWakeSource } from "./workevents.ts";

const handles = new WeakMap<object, Readonly<{ site: GithubListSite; target: Readonly<WakeTarget>; digest: string; labels: boolean }>>();
const failed = { state: "failed" } as const;
const refused = () => new WakeKindRefusal("Choose a work list this lead can read.");

async function checkedOwnerIn(tx: Tx, { projectId, team, lead, conversationId }: WakeTarget, list: string): Promise<string> {
	if (!list.startsWith("gh:")) throw refused();
	// Pause gates a run, not the lead's standing to read work or bind a wake-up in settings.
	const standing = await wakeTargetIn(tx, conversationId, true);
	if (standing.kind !== "lead" || standing.target.projectId !== projectId || standing.target.team !== team ||
		standing.target.lead !== lead || standing.target.conversationId !== conversationId) throw refused();
	const checked = await checkTeamWorkIn(tx, projectId, { kind: "agent", agentId: lead, conversationId }, "list", list);
	if (checked.caller?.team !== team || checked.target.list !== list || await listOwner(list, tx) !== checked.target.owner) throw refused();
	return checked.target.owner;
}

export const githubWorkWakeSource: WorkWakeSource = {
	async bindIn(tx, spec, target) {
		const pinned = Object.freeze({ ...target });
		const list = spec.list, labels = spec.events.includes("labelAdded");
		try {
			const owner = await checkedOwnerIn(tx, pinned, list);
			const site = await resolveGithubListIn(tx, pinned.projectId, list);
			if (site.target.owner !== owner) throw refused();
			const digest = await githubWorkSiteDigestIn(tx, site);
			const handle = Object.freeze({});
			handles.set(handle, Object.freeze({ site, target: pinned, digest, labels }));
			return Object.freeze({ digest, handle });
		} catch { throw refused(); }
	},
	async read({ digest, handle }, signal) {
		if (signal.aborted || typeof handle !== "object" || handle === null) return failed;
		const pinned = handles.get(handle);
		if (pinned === undefined || pinned.digest !== digest) return failed;
		const { site, target, labels } = pinned;
		const proved = new Error();
		try {
			await commitWakes(async (tx) => {
				if (signal.aborted || await checkedOwnerIn(tx, target, site.target.list) !== site.target.owner ||
					await githubWorkSiteDigestIn(tx, site) !== digest) throw refused();
				// Like the local source, roll a read-only proof back rather than materialize any document drafts.
				throw proved;
			});
		} catch (error) { if (error !== proved) return failed; }
		if (signal.aborted) return failed;
		// Share the backend's poll and leave its in-flight read alone on abort. The kind rebinds before using the result.
		const snapshot = await readGithubWorkSnapshot(site, { labels });
		return signal.aborted ? failed : snapshot;
	},
};
