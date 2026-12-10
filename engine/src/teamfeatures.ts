// Teams' features (docs/projects.md, 15.14): one list, spread once into FEATURES (features.ts) after `github`, so that
// teams' greetings come last (4.4). Each later piece turns its own two commented lines below into code, an import and
// an entry, and touches no other line of this file; main.ts needs no change for a feature or request to register.

import type { Feature } from "./features.ts";
import { teams } from "./teams.ts";
import { teamWorkFeature } from "./work.ts"; // piece 6
// import { teamTool } from "./teamtool.ts"; // piece 9
import { wakeups } from "./wakeups.ts"; // piece 10
// import { watchers } from "./watchers.ts"; // piece 11
// import { commandChecks } from "./checks.ts"; // piece 17
// import { toolChecks } from "./toolchecks.ts"; // piece 18
// import { workEvents } from "./workevents.ts"; // piece 19
// import { lookOver } from "./lookover.ts"; // piece 20

export const TEAM_FEATURES: Feature[] = [
	// The document, the preview switch, the `teams` event, `teams.list` and `teams.setPreview` (piece 2).
	teams,
	teamWorkFeature, // piece 6
	// teamTool, // piece 9
	wakeups, // piece 10
	// watchers, // piece 11
	// commandChecks, // piece 17
	// toolChecks, // piece 18
	// workEvents, // piece 19
	// lookOver, // piece 20
];
