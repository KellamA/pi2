# Issue tiers: how hard the work is

Give every issue one difficulty tier when it is filed. Tier 1 is the hardest; tier 4 is the easiest. The tier says how much judgment and skill the work needs, not how important it is or how long it will take. When in doubt, choose the harder tier. If the work turns out to be harder or easier than it looked, change the tier and note why.

| Tier | Choose it for | Example |
|---|---|---|
| **1** | Work with costly mistakes, substantial design decisions, or a difficult investigation spanning components. | Change who may answer an approval across the engine and the phone without weakening the existing checks. |
| **2** | Work with a clear goal that still needs independent diagnosis, design judgment, or coordination across several parts of the app. | Replace an issue field across the GitHub backend, the local work list and both apps, with tests for older data. |
| **3** | Bounded work in a familiar part of the codebase. The fix is mostly understood, but the worker may need to find the right place, choose an implementation, or add a test. | Fix a known label formatting bug in one view and add a regression test. |
| **4** | Small, fully specified, low-risk work that fits in the local model's context. Nothing is left to decide; a command-line check proves it, with no visual judgment or reproduction under load. | Replace exact wording in named files and run the named check; see #373 for the first issue a local model took to an open pull request. |

For **tier 4**, write the steps in order. Name the files and the sections to read, give the exact wording where it matters, list the checks and expected results, and say where to stop. Do not use tier 4 for work that can delete files, signal processes, touch the login item, permissions, credentials or releases, or change what a person is asked to approve.

## Who sets the tier

The orchestrator picks the tier when it files an issue. A worker files without one; the orchestrator sets it when reviewing the issue, before handing it out. Workers never set or change a tier. If an issue seems to have the wrong tier, say so in the report.

In a project, the orchestrator sends a numeric `tier` with `work` `file` or `classify`; `file` leaves out a tier a worker gives. Outside a project, the orchestrator uses:

```bash
scripts/issue idea "Title" --tier 4 --body-file body.md
scripts/issue classify 123 2
```

`scripts/issue list` shows the tier labels, and `scripts/issue audit` reports open issues with no tier label or more than one. An old `local model` or `cloud model` label does not imply a tier.

## Which agent gets the work

This repository's project rules name the workers: tier 1 uses the strongest cloud model, tier 2 the next one down, tier 3 a cheap cloud model, and tier 4 a local model. The orchestrator tries the worker for the issue's tier first. If its usage limit prevents a start, try the next harder tier without waiting, until a worker can start or there is no harder tier left.

This is an assignment rule for this project, not part of pi²'s work tool. pi² stores the four tiers; it does not choose an agent or try another tier automatically.
