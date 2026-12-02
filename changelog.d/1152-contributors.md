### For contributors
- `.github/CODEOWNERS` also gives the owner `engine/scripts/test-files.ts`, `engine/scripts/test-platform.ts` and `engine/scripts/test-run.ts`, which decide which engine tests `npm test` and CI run: a change to one of them could drop a protected test from the run without touching the test. `scripts/test-auto-merge` holds the three to it.
