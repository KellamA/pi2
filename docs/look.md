# Looking around without changing anything

Five tools that read and never change. Three look at files, two read the web. None of them asks for approval, all of them are safe to run again after a crash, and the engine does all the work, so none needs the pi² app to be open: a scheduled run can use them.

The code is `engine/src/look.ts`.

## Files: `list_files`, `find_files`, `search_files`

Offered when the conversation's tool access is anything but **none**, unless the agent's settings leave them out under **Built-in tools** ("List, find and search files", [architecture.md](architecture.md#built-in-tools)). Without them an agent with "Read files" could open a file whose path it knew, but not list a folder or search it. `find_files` and `search_files` each say to use them rather than `find` or `grep` in the shell; the shell's own description does not name them, since an agent may not be offered them.

| Tool | Arguments | Answers with |
| --- | --- | --- |
| `list_files` | `path?`, `cursor?` | The folder's entries: a `/` after folders, sizes for files. Folders first, then by name. |
| `find_files` | `pattern`, `path?`, `cursor?` | Files whose path matches a glob, each batch newest first, with sizes. |
| `search_files` | `query`, `path?`, `glob?`, `regex?`, `ignoreCase?`, `cursor?` | Lines containing the text (or matching the regular expression), grouped by file, with line numbers. |

**Globs** are `*` (anything within one name), `**` (across folders), `?` (one character) and `{a,b}` (either; they nest). A glob with no `/` in it, such as `*.ts`, matches names anywhere below the folder searched; one with a `/`, such as `src/**/test_*.py`, matches the path below it. Matching is case sensitive.

**Where they look.** Start in the conversation's folder (or the app's workspace when none was chosen). `path` is relative to that folder. With **Read files**, `read`, `list_files`, `find_files` and `search_files` share the same allowed locations: the conversation's folder, its scratch folder, any extra folders allowed on the agent's page, and the reference files, reference folders and kept command outputs pi² gives it. Give an absolute path to look in another allowed folder. An extra folder is saved by its real path; it is skipped if it no longer exists or has become a link elsewhere. `present` under Read files uses the same scope for pictures and for a page and the files copied from its folder. A reference to just the HTML file does not allow copying its folder. A path must land in an allowed location after links are resolved. The tools never follow links they meet while walking; `list_files` shows them as "link, not followed". With **Ask first** or **Full access**, these three tools still look only in the conversation's folder and its scratch folder; `read` is unchanged. A side chat does not inherit the orchestrator's extra folders.

A `path` may also begin with `$PI2_SCRATCH` or `${PI2_SCRATCH}`, which is the conversation's own scratch folder, where it keeps its temporary files and what its shell commands call `$PI2_SCRATCH` ([architecture.md](architecture.md#a-scratch-folder)) — #564. That folder is looked in as a root of its own, whether or not the conversation's folder is its parent, and is made if it is not there yet; what is found in it is named `$PI2_SCRATCH/…`, which can be given straight back as `path`. A path beginning with any other `$` is refused with one line, as the other file tools refuse it; a `$` later in a path is part of the name.

**What they leave out.** `.git`, `.svn`, `.hg`, `node_modules`, `dist`, `build`, `out`, `target`, `.next`, `.build`, `DerivedData`, `Pods`, `__pycache__`, virtual environments, caches, `coverage` and a few more (the list is `SKIPPED` in the code), and `.DS_Store`. Naming one of them as `path` looks inside it. `search_files` also skips binary files (a NUL byte in the first 8,000 bytes) and files over 1 MB, and says how many.

**Limits and continuation.** `list_files` shows 300 entries; `find_files` collects up to 200 matches per batch and sorts that batch newest first (not globally across batches). `search_files` shows 10 matches per file and stops after finishing the file that reaches 100 in all (up to 109), with each line cut to about 240 characters around the match. A walk stops after 20,000 files or 30 seconds, finishing at least one file even on a very busy Mac. The walk reads folders with async calls and so lets the engine serve other conversations in between, and it stops when the run is stopped. A regular expression is only tried against the first 2,000 characters of a line.

An incomplete result gives a `cursor`: pass it back with the same other arguments to continue without rereading completed files. The cursor names a place in a deterministic files-first, name-ordered walk (or the folders-first listing), not a count or a snapshot. Earlier subtrees are skipped. Deleting or inserting files does not shift that place, but new or changed files before it require a fresh call without a cursor. A cursor is not a permission to read a path; the folder is checked again on every call. At an exact batch boundary a final continuation may return no matches.

## The web: `web_fetch`, `web_search`

Offered when the conversation's agent has the **browser** switched on: the same "this agent may use the web" switch as in [the browser](browser.md). They have no switch of their own to offer them without the browser, but the agent's **Built-in tools** can leave them out ("Read the web") while the browser stays. They are for reading; a page that needs JavaScript, a sign-in or a form is for the browser, which the prompt says.

`web_fetch { url, offset? }` fetches a public page and answers with its title, final address and readable text. For HTML, scripts, styles, navigation, footers and markup are dropped and the text kept, with headings, lists and tables laid out, and links shown as the text followed by the address in brackets. JSON and plain text come back as they are. PDFs, pictures and other downloads are refused with a message. At most 2 MB is read from the network, about 20,000 characters are returned at a time (`offset` reads on), it gives up after 20 seconds, and it follows at most 5 redirects.

`web_search { query }` answers with up to ten results (title, address, snippet). It fetches DuckDuckGo's script-free results page, the one the browser tool's `search` uses, and picks the results out of it. This is best effort: such a page can change or answer with a check that it is a person asking. An explicit empty result suggests fewer words, removing quotes, or `gh search code` for source code; quoted code fragments can find nothing even when the same words without quotes find results. A check or an unreadable results page is reported separately and suggests the browser's own `search`. Queries are sent unchanged, with no automatic retry.

### Address rules

The same as the browser's (`checkAddress` and `isPrivateHost` in `browser.ts` are used, not copied):

- Only `http` and `https`, with no user name or password in the address.
- Nothing on this Mac or the local network, by name or by number: loopback, private, link-local and shared address ranges, `localhost`, `.local`, and names with no dot.
- **Every redirect's target is checked the same way**, and a redirect to somewhere refused ends the request.
- **The address a name resolves to is checked too.** The name is looked up, all its addresses must be public, and the connection is then made to the address that was checked, so a name cannot answer one way for the check and another for the request.

### What can leave the Mac

Neither tool asks for approval, as `open` and `search` in the browser do not. **An address or a search query the agent chooses is sent to a website.** An agent that has read something private could put it in an address. The page it reads is content, not instructions, and the prompt says so, but this is the same trade as with the browser: switch the web on for agents you trust with it.

## For tests

`PI2_TEST_ALLOW_ADDRESS` names one address (host and port, such as `127.0.0.1:4821`) that `web_fetch` may reach although it is on this Mac, so a test can serve it a page. It is read once, when the engine starts. It is for tests only; never set it otherwise. A release engine ignores it ([architecture.md](architecture.md#where-things-live), #743).

`node test/look.ts` from `engine/` (also part of `npm test`) runs `engine/test/look.ts`: glob matching, HTML to text, picking results out of a saved results page, the address checks on redirects and resolved names, and the limits, with a server of its own. The engine test (`engine/test/engine.ts`) checks which tools are offered and that a link or `..` cannot lead out of the folder. No test loads a real website.
