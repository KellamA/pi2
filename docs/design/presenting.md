
# Presenting: the design

*The design for [#946](https://github.com/KellamA/pi2/issues/946), made before any of it is built. Once it is built, the guide and `docs/presenting.md` say how it is; this page stays as the design it came from. The pictured mockups of the card and the window are made from [presenting/mockups.html](presenting/mockups.html): open it in a browser, or see "The mockups" below.*

An agent that makes something visual today can only write a file and name its path, or read a picture so that it sits folded in a tool row's detail. This design gives it a built-in tool, `present`, that puts pictures and mockup pages in a card of their own in the conversation, open, large and labelled; Expand opens them in a window of their own that follows newer versions; and the card can ask the person to pick one.

## Words

- **Presentation**: what one call of the tool shows: a title and one to six **items**. It has an id in its conversation, `p1`, `p2`, …
- **Item**: a picture file, or a **page** (an HTML file with what lies in its folder and below).
- **Version**: the same presentation shown again (`update: "p2"`). Version 1 is the first call.
- **Variant**: one of several items shown to choose between. Each has a **label** (A, B, C, or the agent's own) and a **caption**.
- **Snapshot**: a picture of a page as pi² drew it when it was presented, for the card, the phone and an agent's own look.

## What the person sees

### The card

A `present` call is drawn as a card at its place in the conversation, not as a one-line tool row: open, never folded behind a chevron.

- **One item**: the title, the picture as wide as the column allows (at most its own size, never taller than about two thirds of the pane), the caption under it.
- **Several items**: side by side, each with its label and caption, so the person can answer "B, but with the warning colour of A". Six at most. In a narrow pane, and on the phone, they page sideways, one at a time, with the labels as tabs. How exactly is the owner's choice of look (A, B or C below).
- **A page** is shown as its snapshot, with a small "Page" mark and its drawn size, and opens live in the window. (Why not live in the card: [Safety](#a-page-an-agent-wrote-is-untrusted).)
- **Expand** (a button on the card, and a click on any picture) opens the window at that item. On the phone it opens the page's own picture viewer, full screen, swiping between the items.
- **A newer version** of the same presentation (the agent called `present` with `update`) is a new card further down, saying "Version 3 of p2"; the older cards stay as they were, each with "A newer version is below".
- **What the agent is told** is not on the card. The tool's answer (sizes, a page's console errors) is in the call's row, folded under the card, for whoever wants it.
- **Copying** the card gives its title, and each item as `[Picture A: login-a.png — Compact form]`; a turn's Copy and Export do the same.

### Picking

With a `question`, the card ends with it and a button for each choice ("Use A", "Use B", "Use C" unless the agent names its own), and a field for an answer in words, as a question card does today. Return sends the words, as in the question card (`keys.js`).

- The question is listed **under Needs you** as a decision, with the presentation's pictures small on its card (in the hub, on the Dashboard and behind the menu bar item), so it can be answered from there too, and Expand works there as well.
- Answered, the buttons go and the card says "You chose B" or quotes the words. Withdrawn or ended, the card says it no longer waits, as cards do today.
- The phone shows the same buttons, and answers the decision as it answers one today.

### The window

Expand opens the presentation in **a window of its own**, one per presentation: Expand on another card of the same presentation brings that window forward at that version.

- **The frame says whose it is.** Its title is the presentation's title, and a bar along its top, drawn by pi² (not by the page), names the agent and the conversation ("Mockup by Forge · Sign-in screen · pi2"), the version ("Version 3 of 3", with ‹ › to step back to older ones), and for a page "Drawn from Forge's files · network off". The bar stays in full screen.
- **Moving between items**: a strip of the items along the bottom, with their labels, and ← → keys. The strip folds away (and comes back with a key) for a bigger stage.
- **Pictures**: fit to the window, or actual size (⌘0 and ⌘1), zoom with a pinch or ⌘+ ⌘−, scrolled when larger than the window; the background behind a picture light, dark or chequered (for transparency).
- **Pages**: live, at the window's size, or at a width chosen from Phone (390), Tablet (820), Desktop (1280) and Fit, scrolled, hovered and clicked as in a browser. Reload draws it again from the copy. "Allow network for this page" turns the network on for the version shown, after a confirmation that says what that means. If the preview no longer shows that conversation, presentation and version when the person confirms, nothing is allowed; the person must ask again for the version now shown.
- **Full screen** from the green button or ⌃⌘F; the bar and the strip stay.
- **It follows the conversation.** While it is open, a new version of the same presentation shows in it at once, at the item that was shown; the person can step back to older versions. It stays open while the conversation goes on and after the agent finishes, and closes with the conversation's archiving or deletion.
- **No window on the phone** for now: the picture viewer is its Expand. A page is shown there by its snapshot, with "Open it on your Mac to use it".

### Elsewhere

- **A sub-chat's presentation** is in its own conversation, as any entry is, so it shows wherever that is opened: in place of the board, in a pane Beside, in the Archive. A question with it is under Needs you in the orchestrator's hub with its pictures. The orchestrator's hand-off row does not repeat it.
- **A project's shelf** of everything presented is for later ([Roadmap](#roadmap)).

## What the agent gets

### The tool

A built-in tool, `present`, listed in an agent's settings under **Built-in tools** as "Present pictures and mockups" ("Shows you pictures and mockup pages it made in a card of their own, with a window to see them large, and can ask you to pick one. Without it, an agent can only name the files."). On by default, offered where tool access is not off (`needs: "files"`), since it reads files as `read` does. Not in chat mode's `CHAT_TOOLS` for now: a chat makes no files to present but its documents.

The name is the owner's to choose; see [What the owner decides](#what-the-owner-decides).

Its declaration, word for word:

```ts
defineTool({
	name: "present",
	description:
		"Show the person pictures or mockups in a card of their own in the conversation, large, with a label and a caption under each. They can open it in a window, full screen, and step between the items. " +
		"Use it whenever the person asks to see something, and for anything visual you made (a screenshot, a design, a mockup page), instead of naming its path. " +
		"Each item is a picture file (PNG, JPEG, GIF, WebP or SVG) or a page: an HTML file, shown with what lies in its folder and below, drawn with its scripts on and the network off, so put everything it needs in that folder and keep the folder to the mockup. " +
		"Give several items to offer variants side by side, labelled A, B, C or with short labels of your own, each with a caption saying how it differs. " +
		"With `question`, the card asks the person to pick, and the call waits for the answer; with `wait: false`, in a project, it returns at once and the answer comes to you later as a message. " +
		"To show a new version of something you presented before, pass its id as `update`: the person's window then shows the new version and keeps the older ones. " +
		"The files are copied as they are now; a later change to them is not shown until you present again. " +
		"The answer says what was shown: each item's size and, for a page, whether it loaded, its console errors, the addresses it tried to reach, and a picture of it as drawn that you can read or look at.",
	parameters: obj({
		title: str({ description: "What is shown, in a few words, such as \"Sign-in screen, three layouts\"" }),
		items: arr(
			obj({
				path: str({ description: "A picture file or an HTML file, relative to the conversation's folder or absolute" }),
				label: opt(str({ description: "A short label, 12 characters at most, such as \"Compact\"; A, B, C… in order when left out" })),
				caption: opt(str({ description: "A line or two shown under it: what this one is, or how it differs" })),
			}),
			{ description: "What to show, in this order: 1 to 6 items" },
		),
		question: opt(str({ description: "A question for the person to answer by picking, such as \"Which layout should I build?\"" })),
		choices: opt(arr(str(), { description: "With question: the answers offered as buttons, 2 to 6, 60 characters each; by default \"Use A\", \"Use B\"… one per item. The person can always answer in words instead" })),
		wait: opt(bool({ description: "With question, in a project: false returns at once, and the answer comes later as a message. Default true" })),
		update: opt(str({ description: "The id of something presented before in this conversation, such as \"p2\", to show this as its new version" })),
	}),
	replay: "safe", // run again after a crash, it finds its own record by its call and copies nothing twice
});
```

- **Refused before anything is copied**, each with what to do instead: no title, or one over 120 characters; no items or more than six; a label over 12 characters or two the same (compared without case, an agent's label against a default letter too); a caption over 400 characters; a path `read` could not read (the same reach and the same checks: the conversation's folder, `~`, `$PI2_SCRATCH`, and no other variable), or one whose last part is a symbolic link (present follows none: "present the file it points to"); a file that is neither a picture of a kind it takes nor HTML (`.html`, `.htm`); one over the [limits](#where-presented-files-are-copied-and-their-limits); `choices` without `question`, or not 2 to 6 of at most 60 characters; `wait: false` outside a project ("In a conversation outside a project, a question waits for its answer; leave out wait"); `update` naming no presentation of this conversation.
- **A text-only model** uses it as any other: it writes the page, presents it, and learns from the answer whether it drew (an empty page, a script error, a stylesheet it could not reach), and can `look` at the snapshot when the person has chosen a model that looks at pictures ([pictures.md](../pictures.md#a-model-that-looks-at-pictures)).
- **Its prompt section**: none. The description says when to use it; agents of this repository are told to present what `scripts/test-copy shot` and `scripts/iphone-sim shot` make ([below](#from-a-test-copy-or-a-simulator)).

### Its answer

Text only: the presented pictures are not put in the model's request (they would be paid for on every later turn, and a text-only model cannot take them). For example:

```
Presented "Sign-in screen, three layouts" as p2, version 3. The person sees a card in the conversation and can open it in a window.
A  mockups/signin-a.png: PNG, 1440×900, 212 KB
B  mockups/signin-b/index.html: page, 7 files, 1.2 MB; loaded in 0.4 s; drawn 1280×2140 (taller than the window: it scrolls); 1 console error: "TypeError: null is not an object (evaluating 'form.addEventListener') at app.js:12"; blocked, since the network is off: https://cdn.tailwindcss.com/3.4.1 (put it in the folder instead)
C  mockups/signin-c.svg: SVG, 1440×900, 18 KB
Pictures of the pages as drawn: $PI2_SCRATCH/presented/p2-v3-B.png. Read it, or look at it, to check it.
To show a new version of this, call present again with update: "p2".
```

- A page that drew nothing visible says so: "**it looks blank**: nothing but its background was drawn, and its body has no text".
- A page not drawn because no pi² window is open on the Mac (the engine running for a phone alone): "not drawn yet: pi² is not open on this Mac. The person sees it once it is; nothing was checked." The page is drawn when the app next connects; nothing further reaches the agent.
- With a question and `wait` (the default): the answer follows it, "The person chose B." or "The person answered: B, but with the warning colour of A". A message from the person instead ends the wait as `ask_user`'s does (`heed.ts`), and the question is taken away.
- With `wait: false`: "The question is under Needs you; the answer comes to you as a message."

### How it sits with the other picture tools

- **`read` of a picture** stays the way an agent sees a picture for itself: it is put in the model's request and its row folds. `present` is for showing the person, and puts nothing in the request.
- **`look`** (#540) answers a text-only model's question about a picture; `present`'s answer names the snapshots of its pages so that `look` can check them.
- **`make_picture`** keeps its row. Showing its pictures as a presentation (they are in the conversation, not in files) is for later.
- **The computer tool's and the browser's screenshots** are not files. Presenting "the newest screenshot" (`items: [{ screenshot: "latest" }]`) is for later; for now an agent saves what it wants shown.

### From a test copy or a simulator

Not a step of its own. `scripts/test-copy shot` and `scripts/iphone-sim shot` already write a file, and presenting it is the next call: `present` with that path. A source that takes the picture itself (`from: "test-copy"`) would put this repository's scripts, and a capture under pi²'s own Screen Recording permission, inside a tool every agent of every project has. Instead, `docs/agents.md` gains one line: present the pictures you take of a copy or a simulator, labelled, rather than naming their paths (part of the guide piece below).

## The contract

What each side does, exact enough for the engine, the transcript page and the app to be built at the same time. Names are final unless the owner renames the tool, which renames only `present` and the `present.*` requests.

### Where presented files are copied, and their limits

The engine copies every item when the tool runs, before it answers, into the data folder:

```
presented/<conversation>/blobs/<sha256>          each file's bytes, once, by content (a file shared by versions is kept once)
presented/<conversation>/pages/<sha256>.json     a page's manifest: { "entry": "index.html", "files": { "<path>": { "sha256", "bytes", "type" } } }
presented/<conversation>/phone/<sha256>          a picture's copy at a phone's size, by the original's SHA-256, made when a phone first asks (#1213)
```

`<conversation>` is the conversation's id, or for a chat's versions the chat's (`chatIdOf`). A page's folder is the HTML file's own folder and everything below it, without hidden files or folders (`.git`), `node_modules`, and symbolic links, whether they lead out of the folder or not (as built: a link is never followed, so none is judged); paths in the manifest are relative, `/`-separated and normalised (no `.` or `..` part, no backslash or control character, 1,024 bytes at most and 255 a name, in UTF-8; a file whose path is not is left out). The item's own path is held to the same 1,024 bytes and 255 a name, and refused past them with a sentence. All of this is judged on real paths: the page's folder is the real path of the HTML file's folder, and the walk starts from it. A page whose real folder is the home folder's real path, one that holds it, or `~/Library` is refused before anything in it is read, however the path is written (a link to the home folder, at the page's folder or above it, is the home folder): walking it would read the person's whole Mac, and folders macOS asks before letting pi² read. The rest of `~/Library`, where agents' worktrees are, is not refused. During the walk, a folder that has become a link, or is no longer its own real path, is refused before it is listed, and every file opened must be the file at its path (the same device and inode) in a folder whose real path is under the page's, or the call is refused as changed while copied. A walk that opens more than 2,000 folders is refused as no mockup's.

Every file is read once, from one descriptor opened without following a link at its name (`O_NOFOLLOW`): its size is checked on that descriptor, exactly that many bytes must be read, and its size, time and inode must be the same after, or it "changed while it was being copied" and the call is refused. The blob is written from those bytes, to a new name and then renamed, so a reader never sees half of one.

| Limit | |
|---|---|
| Items in one call | 6 |
| A picture | 20 MB; at most 16,384 pixels a side; PNG, JPEG, GIF, WebP by their first bytes (as `attachments.ts` checks), SVG of 2 MB at most |
| A page | its folder: 500 files, 50 MB |
| One call | 100 MB in all |
| One conversation | 500 MB of distinct files; a call past it is refused, saying how much the conversation holds |

- **Kept** as long as the conversation: through archiving, in a [backup](../architecture.md#where-things-live) (`backup.ts` copies `presented/` with the database, and a restore brings it back), and removed when the conversation is deleted. A fork clones its conversation's folder (APFS clones: no space until either changes), so each conversation's cards stand alone.
- **Counted** in Settings › Storage, under the data folder's line: "Presented pictures and pages: 312 MB, in 14 conversations", from `engine.info`'s new `presented: { bytes, conversations }`.
- **A snapshot** of each page is a blob too, a PNG at 2× of the card's drawing size, 1280×800 points. It is also written to `presented/` in the conversation's scratch folder (`$PI2_SCRATCH/presented/p2-v3-B.png`), for the agent to read or look at; that copy may go with the scratch folder, the blob stays.

### What is stored

A document of the conversation, `pi2.presented` (scope: conversation), the index the window and waiting cards read:

```ts
type PresentedDoc = { next: number; items: Record<string, PresentationRecord> }; // keyed "p1", "p2", …

type PresentationRecord = {
	id: string;              // "p2"
	versions: PresentedVersion[];
};

type PresentedVersion = {
	version: number;         // 1, 2, …
	callId: string;          // the call that presented it; a call run again finds its version by this
	createdAt: number;
	title: string;
	items: PresentedItem[];
	question: PresentedQuestion | null;
	/**
	 * The person's "Allow network for this page", for this version's pages alone: a new version starts with it off, so a
	 * page the agent changes after the person allowed one does not inherit it. Each change, the newest 100, with when.
	 */
	network: { allowed: boolean; changes: { allow: boolean; at: number }[] };
};

type PresentedItem = {
	label: string;           // "A", or the agent's
	caption: string | null;
	kind: "picture" | "page";
	name: string;            // the path as the agent gave it, for the card's tooltip and Copy
	mimeType: string;        // "image/png" …, "image/svg+xml"; "text/html" for a page
	sha256: string;          // a picture's blob, or a page's manifest
	bytes: number;           // a picture's, or a page's folder's
	files: number;           // 1 for a picture
	width: number | null;    // a picture's pixels (an SVG's stated size, or null); a page's drawn width in CSS pixels (1280), null until drawn
	height: number | null;   // a picture's pixels; a page's drawn height, the whole of it
	/** A page's picture as drawn: "drawn" with its blob, "pending" while no app has drawn it, "failed" with why. */
	snapshot: { state: "drawn"; sha256: string } | { state: "pending" } | { state: "failed"; reason: string } | null; // null for a picture
	/** What drawing it found, as the agent was told: for a page only. */
	/** `console`: every line, its level first as the app gives it ("log: …", "warn: …", "error: …"); `errors`: how many begin "error: " (console.error, a script error, an unhandled rejection). A warning is a line, not an error. */
	drawn: { loadMs: number; blank: boolean; console: string[]; errors: number; blocked: string[] } | null;
};

type PresentedQuestion = {
	text: string;
	choices: { id: string; label: string }[];   // ids "c1", "c2", … as needs.ts makes them
	words: true;                                 // an answer in words is always taken
	need: string;                                // the Inbox item's id (it waits) or the stored need's ("n…", wait: false)
	/** Set once it has ended: the choice's label or the words, or why it ended. */
	answer: { chose: string } | { words: string } | { ended: "withdrawn" | "messaged" | "stopped" } | null;
};
```

The tool's result (`details`) holds the whole `PresentedVersion` as it was when it was presented, with `presentation: "p2"` beside its fields (`{ presentation, version, callId, createdAt, title, items, question }`, one flat object, as the transcript page reads it), and, once its question is answered, that answer in `question.answer`; so an Export, a fork, or a page with no access to the document still draws the card; the document is the newer truth (a snapshot drawn later, an answer).

### The question

- **It waits** (the default): an Inbox item, as `ask_user`'s, with `kind: "question"`, `tool: "present"`, and two new optional fields, `choices` and `presentation: { conversationId, presentation, version }`. On the wire (`needs` event, 3.9 of [projects.md](../projects.md)) it is a **`decision`** with `blocking: true`, `words: true` and the same `presentation`, so every Needs you card and the phone already draw it and answer it with `{ kind: "decision", choice }` or `{ kind: "decision", text }` through `claim`. The waiting call is given the chosen choice's label or the words.
- **`wait: false`** (a project only): a stored need of kind `decision` with `presentation` added, put as `needs_you` puts one; the answer comes back as a wake of kind `answer` (`wakes.ts`).
- Either way the engine sets `question.answer` in `pi2.presented` when it ends. A stored decision's answer or withdrawal is written in the commit that ends it (`claim`'s, `needs_you`'s withdraw, a conversation put away). An Inbox item is taken in memory, as every one is, and the waiting call writes the answer in its next commit; a message ends it as `{ ended: "messaged" }`, stopping the run as `{ ended: "stopped" }` in a commit of the engine's own, since the call's context is cancelled.
- With no `choices`, there is one per item, "Use A" for item A: with a single item, that is one button, and the person can still answer in words. The answer the agent is given says a default choice by its item's label ("The person chose B.") and one of its own in quotation marks ("The person chose “Neither”.").

### Drawing a page: the engine asks the app

The engine never loads a page. As the browser does, it asks the app that registered to draw:

| Direction | Message | |
|---|---|---|
| app → engine | `present.register {}` | This connection draws pages. The latest app to ask draws. Answer `{}` |
| engine → app | event `present.draw { requestId, conversationId, presentation, version, item, width: 1280, height: 800 }` | Draw this page as [below](#how-a-page-is-drawn), offscreen |
| app → engine | `present.drawn { requestId, ok, loadMs, blank, height, console, blocked, snapshot?: { mimeType: "image/png", data }, reason? }` | What it found. `console` at most 50 lines of 500 characters; `blocked` at most 20 addresses of 2,048; `reason` 500; the snapshot a PNG of 20 MB at most and 16,384 pixels a side. Answer `{ answered }`: false for a request id this engine did not ask this connection, or one already answered; an answer past a bound is refused with an error and the draw stays waiting |

The tool waits for the answer at most 20 seconds a page (pages of one call are drawn at the same time; `PI2_PRESENT_DRAW_MS`, a development engine's test switch, sets another), then answers with what it has: a page not answered by then is `pending`, drawn when it is answered, as is every page `pending` when an app registers. `present.drawn` stores the snapshot as a blob and the findings in the item, and sends `conversation.presented`.

### Events and requests for the app and the phone

| Request | Who may send it (`answers.ts`) | |
|---|---|---|
| `presented.list { id }` | anyone; a device: reading (#1213) | `{ items: PresentationRecord[] }` for the window and the phone's card: every version |
| `presented.picture { id, presentation, version, item }` | anyone; a device: reading | `{ mimeType, data }`: a picture, or a page's snapshot. Refused for a page whose snapshot is not drawn. A device is given only a copy the Mac makes at the phone's size ([below](#the-phone)) |
| `presented.page { id, presentation, version, item }` | anyone; not a device, for now | `{ entry, files: [{ path, bytes, type }] }`: a page's list of files, its manifest, by path, for the page view before it asks `presented.file`; refused as `presented.file` is (a picture, a version or item the record lacks, a deleted conversation's). At most about 1.06 MB: 500 files of paths up to 1,024 bytes |
| `presented.file { id, presentation, version, item, path }` | anyone; not a device, for now | `{ mimeType, data }`: one file of a page, by its manifest path; refused for a path the manifest does not have |
| `presented.network { id, presentation, version, allow }` | the app only (a setting of the person's) | Stores that version's `network`, and the change with its time, in the record; says it in `engine.log`; sends `conversation.presented` |
| `present.register`, `present.drawn` | the app only (the app's host role, as `browser.register`) | Above |

`id` is the conversation as the app shows it (the chat's id for a chat). Every one of these must be named in `answers.ts`'s lists, which is a path waiting for the owner's review ([Roadmap](#roadmap)).

The event **`conversation.presented { id, record: PresentationRecord }`** goes to every connection subscribed to that conversation (as `conversation` events do) whenever a version is added, a snapshot drawn, the network switch changed, or a question ended. It follows every commit that changes `pi2.presented`, whatever made it, and carries each record that changed, whole.

- **To a phone too** (#1213): `TO_A_DEVICE` (`remote.ts`, an owner's path) names it, so a device session that has the conversation open is sent it, masked as every event, and so learns of a snapshot drawn later, a question answered and a new version.

### The transcript page

New in the [messages from the app](../transcript.md#messages-between-the-app-and-the-page):

| Field | What |
|---|---|
| `presented` | `{ records: PresentationRecord[] }`, those changed since last sent, keyed by `id`. The page draws a `present` call's card from the record's version whose `callId` is the call's, or from the result's `details` while it has no record |
| `image` | as today, and also `{ presented: { presentation, version, item }, mimeType, data }` answering the message below |

New messages from the page, each checked by `TranscriptAction` and `TranscriptBridge` as the others are:

| Message | Checked | Then |
|---|---|---|
| `{type: "presentedImage", presentation, version, item}` | `p` and a number; whole numbers; a version and an item this conversation's records have | `presented.picture`, then an `image` message back |
| `{type: "expand", presentation, version, item}` | as above | Open, or bring forward, the presentation's window at that version and item |
| `{type: "choose", need, choice}` | a need waiting in this conversation that is a `present` question; `choice` one of its ids | `needs.answer { id: need, answer: { kind: "decision", choice } }` |
| `{type: "answer", need, text}` | as today's `answer`, for a `present` question by its need's id | `needs.answer { … { kind: "decision", text } }` |

- The page draws a `present` call as a card in place of its row (as it draws a hand-off), with the call's own row, its answer, folded under the card. While the call runs and has no record, the row reads "Presenting Sign-in screen…".
- A picture's bytes reach the page only as `blob:` pictures, as today, so its Content-Security-Policy is unchanged; an SVG is drawn by an `<img>` and so runs no script and loads nothing.
- On a phone (`html.narrow.touch`) the items page sideways one at a time, and Expand opens the existing lightbox with left and right swipes between the items.

### The window, in the app

- **`PresentationWindow`**: a SwiftUI `WindowGroup(for: PresentationRef.self)`, `PresentationRef = { conversationId, presentation }`, so opening one that is open brings it forward. It reads `presented.list` once and follows `conversation.presented`, subscribing to the conversation as a pane does (and closing with it, which keeps the conversation's subscription while the window is open).
- Pictures are fetched with `presented.picture` and drawn natively (`NSImageView` in a scroll view with magnification). Pages are drawn in a `PresentedPageView` as [below](#how-a-page-is-drawn), its files fetched with `presented.file`, a page's files cached in memory for its window's life.
- The bar, the strip and the menus are the app's own SwiftUI views around the page's view, never part of the page.

### The phone

The phone's page shows the card from the same messages; its bridge gains `presentedImage` (an engine read, `presented.picture`, checked as `conversation.image` is) and nothing else. `expand` opens the page's lightbox instead of a window. A question is answered as any decision. A page is its snapshot. `presented.file` and a live page on the phone are for later.

What the Mac sends a phone is option A of [iphone-presenting.md](iphone-presenting.md), the owner's choice (#1213): pictures only. A phone reads a conversation's records with `presented.list`, is sent `conversation.presented` while it has the conversation open, and gets each picture with `presented.picture` as a **copy the Mac makes from the pixels**, never the file an agent made: at most 2,048 pixels on its longer side, upright, a GIF's first frame, with none of the original's metadata, a PNG or a JPEG, made with macOS's `sips` the first time a phone asks, at most one at a time and for 20 seconds, then kept at `presented/<conversation>/phone/` and counted with the conversation's files. An SVG and a page's files are never sent to a phone. [iphone.md 5.7](../iphone.md#57-what-is-never-sent-to-a-phone) has the exact answers, bounds and refusals.

## A page an agent wrote is untrusted

An agent's page is content written by a model that may have read anything: a web page, an issue, another agent's report. It is drawn as a hostile page would have to be.

### How a page is drawn

The same view (`PresentedPageView`, in `TranscriptKit` beside the transcript's so that the phone can have it later) draws it offscreen for its snapshot and live in the window:

- **Its own `WKWebView`, its own web content process.** Never inside the transcript page (whose process holds the bridge to the engine) and never in an `iframe` of it: the transcript's Content-Security-Policy allows no frames and keeps it so. A data store of its own for each presentation, `WKWebsiteDataStore.nonPersistent()`: nothing on disk, nothing shared with another presentation, the browser or the transcript.
- **Loaded from a scheme of its own**, `pi2-presented://<origin>/<path>`, served by a `WKURLSchemeHandler` from the copy alone: the manifest's files, by their normalised path, fetched with `presented.file`; any other path is a 404. `<origin>` is a random name made for each presentation's version as it is loaded, so two versions or two presentations are different origins and share no storage. No `file:` address is ever loaded, and no read access to a folder is given, so nothing outside the copy can be reached, not even the original folder.
- **No bridge.** No `WKScriptMessageHandler` is added to the live view, so `window.webkit.messageHandlers` is empty. The offscreen view used for drawing adds one, `pi2log`, taking only strings for the console lines it reports (capped as above) from its own main frame; it can do nothing but add to the agent's answer, which is untrusted text already.
- **Network off**: a `WKContentRuleList` blocks every load whose address is not `pi2-presented://<origin>/` (http, https, ws, wss, other schemes; `file:` above all), and the scheme handler's responses carry `Content-Security-Policy: default-src pi2-presented: data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src pi2-presented:; form-action 'none'; base-uri 'none'`. A user script at document start in every frame takes away `RTCPeerConnection` and its kin, which neither of those covers. WebKit also connects ahead to an http(s) link's server when the link is clicked, by the person or a script, before the navigation delegate is asked and without the rule list (#964 measured it): the data store's proxy (`proxyConfigurations`) is an HTTP CONNECT proxy on 127.0.0.1 at a port bound and never listened on, so whatever WebKit connects to by itself is refused there and no name is looked up. No proxy is used for this Mac's own addresses, whatever the proxy is told (#1309, measured), so three layers stand between a clicked link and a connection to this Mac. **Natively, WebKit's own switch for the connection ahead of a link is off for the view** (`LinkPreconnect` in `PresentedPageView.switchedOff`, not public, looked up as the view is made; #1328, from #1334's security read): a clicked link is then connected to only once the navigation delegate allows it, which it never does for another host (read: that is what WebKit's switch means; what was measured is below). **Measured on macOS 27.2** (`pi2-presented-check`, against a listener of its own on 127.0.0.1, counting a connection as reaching it, a request or not): with the switch off, nothing connects ahead for each of the ways #1334's security read found past the two guards below (a link whose address the page rewrites in its own click listener, on a script's `click()` and on the person's click, or from a later capture listener on the window; a link in no document clicked with `click()` taken from a frame's first document; a link inside a frame's first document with `target=_blank`; a click that cannot be cancelled, sent with that document's `dispatchEvent`, after which the page puts the address back), and with the switch left on each of them reached 127.0.0.1. **By the user script**, the same script follows an http(s) link by a script's navigation instead, which connects to nothing ahead and which the navigation delegate refuses and says in the window's bar; it reads a link and a click only through built-ins it saved before the page's scripts run (#1309). **A link in a closed shadow root** the user script never sees made (one written in the page's HTML, `<template shadowrootmode="closed">`, one made with `setHTMLUnsafe`, or one made with the original `attachShadow` taken from a frame's first document, where WebKit runs no user script) is guarded the same way from a second script, in a world of the app's own that the page cannot reach and where every shadow root is open, closed ones too (#1328): WebKit's content world configuration with closed shadow roots open, public from macOS 27 and WebKit's own before that, looked up as the app runs. Measured on macOS 27.2: such a link connects to nothing ahead on a script's `click()`, on a click that cannot be cancelled, and on the person's own click (made as AppKit makes a mouse's press and release and handed to the view's own `mouseDown` and `mouseUp`, not through the window server; the page sees it as trusted), and with that second script taken out, and the connection ahead still on, each of them reached 127.0.0.1. An honest page loses nothing to it: a checkbox in a closed shadow root is still checked by the person's click, a link to the page's own next page in one is still followed, and an http link in one is stopped and said as any other (measured on macOS 27.2, and on CI's macOS 26 runner with the world WebKit keeps from before macOS 27). On that macOS 26 runner, to `http://127.0.0.1:9`, the person's click on a link in a closed shadow root, in an open one and in none, and a navigation by a script from the page's world and from the link world, each connected to nothing and never reached the navigation delegate, so none was said; the same five to another port of 127.0.0.1 were each said (#1340, measured). That WebKit refuses port 9 itself, one of the ports browsers refuse, before asking the delegate is the reading of it, not measured as such; macOS 27.2 asked the delegate for all five, and said them. The two guards are scripts: **a page written to get around them can**, which is why the native switch is there. **Known limit, where WebKit lacks the switch** (a WebKit before the ones measured; the check says so rather than failing before macOS 27): the ways above still connect ahead to this Mac's own address, and so does a link in a closed shadow root where WebKit also gives no such world, on any click, the person's own included (#1309 and #1334's read, measured on macOS 27.2 with the switch on). Every way of writing the loopback address reaches it (`127.0.0.1`, `localhost`, `127.1`, `2130706433`, `[::1]`, `[::ffff:127.0.0.1]`; `0.0.0.0` did not). Over plain http nothing is sent; over **https** WebKit sends the opening of a TLS handshake, about 1.5 KB over two connections (#1309; not measured again for #1334's ways). Nothing of the page's or the person's data is in it, beyond the address and port the page wrote. No other host was seen reached: names under `.localhost` went to the dead-end proxy and were not looked up (`localhost` itself is connected to directly, and a plain web view given the same proxy connects to `127.0.0.1` directly too, measured in #1328). Addresses on the local network written as numbers, link-local addresses and `.local` names were not tried, to keep off the network; `pi2-presented-check --measure-lan <address>` measures one, over http, for an address of this Mac, the local network, link-local or unique-local alone, once the Mac's owner allows it (CI never runs it; its header says what it does). Blocked addresses are counted for the agent's answer. **Allow network for this page** permits HTTPS and secure WebSockets (WSS) only, still blocking this Mac and the local network as written. It is the person's choice alone, in the window, never on the card or from the engine. The confirmation is bound to the conversation, presentation and version shown when it opened. If that target no longer matches the preview on confirmation, nothing is allowed, and a fresh confirmation is needed. Cancel changes nothing; a new version starts with the network off.
- **No navigation away.** The navigation delegate allows the first load and links within the same `<origin>` (a mockup of several pages), and cancels everything else, saying in the window's bar "Blocked a link to example.com". No new windows (`javaScriptCanOpenWindowsAutomatically` false and `createWebViewWith` returns nil), no downloads, no element full screen (`isElementFullscreenEnabled` false), no back and forward gestures, no link previews.
- **Nothing that asks the person.** The `WKUIDelegate` answers alerts, confirmations and prompts at once without showing a panel (a panel would look like pi²'s own), refuses file pickers, and denies camera, microphone and screen capture (`requestMediaCapturePermission` → `.deny`) and any other permission without asking. That denial alone is too late: WebKit asks macOS for the camera or the microphone before it asks the delegate, and the page's scheme is a secure context, where `navigator.mediaDevices` is. So what would ask for a permission or put up the system's own sheets is taken away before the page's scripts run, and refused, not tried: **whether macOS would have acted on any of it, and put up a prompt or a sheet, was never measured** (#1328, on the owner's word). **Held natively:** sharing, the asynchronous clipboard, notifications, speech recognition, the location, passkeys and other credentials, and service workers are turned off with WebKit's own switches for the page (`PresentedPageView.switchedOff`; not public, looked up as the view is made), so none of them is there in any document of the page, a frame's first document included (measured on macOS 27.2: `pi2-presented-check` asks `typeof` in six kinds of document and never calls them; #1334's security read also found them gone in a dedicated worker and in a first document after `document.open`). The camera, the microphone and screen capture are denied by the delegate, as is the location on macOS 27: **read from the code**, not measured, since asking would put a prompt up if the denial did not hold; the check only sees that the view answers each of those calls. **Held by the user script** alone, in every frame but a frame's first document: media devices (`navigator.mediaDevices`, `getUserMedia`), payments (`PaymentRequest`, Apple Pay), the file pickers' functions, the eye dropper and WebRTC, and the same as above again where WebKit lacks a switch. A page written to get around a script-held one, with the originals from a frame's first document, still can; on macOS 27.2, media devices, payments, the file pickers and the eye dropper were not there in a frame's first document either, and WebRTC's constructor was, but refused to start and reached nothing (measured, `typeof` and #1309's WebRTC probe). Clipboard reading is off (`javaScriptCanAccessClipboard` false). On macOS 27, where WebKit asks the delegate about the location, it is denied there too.
- **What a page loses as it would have on the phone** (#1294, on the owner's word: "same on both"). Held **natively**: the file chooser (the delegate's `runOpenPanelWith` answers with no file and shows nothing), the page's own full screen (`isElementFullscreenEnabled` false), and, with WebKit's own switches (`PresentedPageView.switchedOff`, #1334's security read), speech (`speechSynthesis`), the wake lock, the media session and WebKit's prompt for the page's own paste: none of them is there in any document of the page, a frame's first document included (measured on macOS 27.2 with `typeof` and `queryCommandSupported`, nothing called). Held **by the user script**, where WebKit has no public setting: copying, cutting and pasting by the page's script (`execCommand`, its command turned into text once), the page's own `copy` and `cut` listeners on the person's Copy (the person can still select and copy, and the page's listeners do not hear it, measured with copy and cut events the check sends, not with a real Copy, which writes the pasteboard; a listener in a frame the page keeps on its first document, where the script does not run, is not stopped, by reading. The page still has a say in what the Copy takes, though, measured in #1328 without copying: a `beforecopy` listener runs when WebKit asks whether Copy can be done, as the Edit menu and the Copy command ask, and can move the selection first; and text off the page or drawn transparent inside a selection is in it. The Copy itself was not run, since it writes the person's pasteboard), a video's own full screen and picture in picture, push, the app badge and contacts (the last three not in this Mac's WebKit at all), and speech, the wake lock and the media session again where WebKit lacks their switches. Media still plays, in the page. **A wall held by the script stops a page that is not trying; a page that takes the originals from a frame's first document, the empty one a frame has before its `src` or `srcdoc` arrives, where WebKit runs no user script, gets past it** (#1309, measured).
- **Its menu**: WebKit's for text (Copy, Look Up), without Reload, Open Link, Download or Inspect Element (Inspect is kept in a development build, as the transcript's is).
- **Drawn only where its walls are verified** (#1340). Several walls here rest on WebKit's calls that are not public: its switches (below) and the calls that end the page's process and say which process it is. Before anything of the page is loaded, the view checks, on the WebKit it runs with, that WebKit's list of its switches can be read, that every switch of `PresentedPageView.switchedOff` it lists is off in the view's own preferences (one it does not list is left to the script, as below), and that the calls to end the page's process and read its number are there in the shape they are called in. If any is not, nothing of the page is loaded: the window says "The page could not be drawn: pi² cannot show this page safely on this version of macOS.", the card says the same words (#1428; any other failure of a page keeps "The page could not be drawn"), and the agent is told the same sentence with what was missing. On macOS 26 and 27.2 all of it is there (measured; `pi2-presented-check` sees each part's absence refused with stand-ins of WebKit lacking it). **Ending a page's process**: WebKit's own call (`_killWebContentProcessAndResetState`), then the process seen gone by its number; a number of 0, which a process still being started reads as, is read again for a moment and never taken as gone. Nothing else ends it: pi² never signals a process by its number, which cannot be proved to still be the view's. A process not seen gone, which is not the same as one known to be alive, keeps its place among the pages' processes, as stuck, until it is seen gone or pi² quits. The live window says so in the app's log; an offscreen drawing does not log it yet (a follow-up), though its place stays taken all the same. An entry of WebKit's list of switches that cannot be read counts as the list not read: the page is not drawn.
- **Its process ending** draws it again, once; a second time says so in the window.
- **Scripts run.** A mockup is often a page that does something: tabs that switch, a menu that opens on hover, a form that shows its error. The issue asks for one that "can be scrolled, hovered and resized", and a text-only model will reach for a script. What makes a script safe here is everything above: its own process, no bridge, no files, no network, no navigation and no panels; turning scripts off would take the mockups' use and leave little risk behind. **For a page's author:** what the walls put in place cannot be replaced (`window.print`, `click`, `dispatchEvent`, `attachShadow`, `execCommand`, `queryCommandSupported`, `queryCommandEnabled`), so a script that assigns one of them, on its prototype or on an element, is ignored, and in strict mode (a module, a class, or `"use strict"`) it throws a `TypeError` (measured, `pi2-presented-check`). The snapshot is taken after the page has loaded and been quiet for half a second (at most 10 seconds), so a script that draws the page is in it.
- **Not live in the card.** The card shows the snapshot. A live page in the card would need either an `iframe` in the transcript page, which puts untrusted content in the process that holds the bridge, or a native view kept over the page's scrolling, which is fragile and has no form on the phone. A click on the snapshot opens it live in the window.

### What stops it looking like pi²

- The page only ever fills the area inside the window's frame. The bar above it (the agent's name, "Drawn from Forge's files", the version, the network's state) and the strip below are pi²'s own SwiftUI, outside the web view, and stay in full screen (`.windowToolbarFullScreenVisibility(.visible)`); the page cannot go full screen by itself.
- The window's title is the presentation's title with "— Mockup by Forge" after it, as Mission Control and the Window menu list it.
- A page draws no panels (alerts and the like are answered without showing), opens no windows, and has no way to ask the engine or the app anything, so a page that draws a fake approval card has nothing behind its buttons: it can only change what is drawn inside its own frame.
- In the card, a page is a picture with a "Page" mark, inside the card's frame, under the card's own title.

### For the security read when it is built

The claims to check: that the live view has no message handler; that a page cannot load a `file:` address, its original folder, another presentation's origin, or any network address with the network off (fetch, XHR, `<img>`, CSS `url()`, `@import`, fonts, WebSocket, `EventSource`, `navigator.sendBeacon`, a form, a meta refresh, a link, `window.open`, WebRTC); that DNS prefetching (`<link rel="dns-prefetch">`) sends no query (WebKit's own setting, or the rule list; to be measured); that the scheme handler cannot be made to serve a path outside the manifest (`..`, encoded `%2e%2e`, a symbolic link in the copy, a very long path); that the manifest is made without following a link out of the folder and without reading a file twice (a file changed between the size check and the copy); and that nothing a page does puts up a panel or a permission prompt.

The engine's claims, as piece 2 built them (`engine/src/presented.ts`; `engine/test/presented.ts` checks each):

- **`presented.picture` finds the conversation as `conversation.image` does**: `Engine.conversation`, which is main.ts's own `conversation`, so a chat's id is its version shown, and an unknown id is refused in the same words. Its files are then read under `presented/<chatOf(that conversation)>/` alone.
- **`presentation`, `version` and `item`** are taken only as `p` and a whole number (`/^p[1-9][0-9]{0,8}$/`), a whole number from 1 and one from 0, and looked up only in that conversation's `pi2.presented` (`Object.hasOwn`, so `__proto__` and `constructor` are no presentations); anything else is refused, and one the record lacks is "This conversation has no such presentation."
- **A blob's SHA-256 comes from the record**, never from the request's parameters (a `sha256` or `path` sent is not read), must be 64 hex digits, and is read only under `presented/<conversation>/blobs/`, each folder from `presented` down checked with `lstat` to be a folder and not a link, the file opened with `O_NOFOLLOW`, and its bytes hashed again: a file changed on disk is refused, not served.
- **A page's snapshot not yet drawn** (pending or failed) is refused: "That page has not been drawn yet: pi² draws it while it is open on this Mac. Try again once it has been drawn."
- **`presented.file` serves only a path its stored manifest has**, by exact string (`Object.hasOwn` on the manifest's `files`), after the manifest itself is read as a blob is (by the item's SHA-256, checked): `..`, `%2e%2e`, an absolute path, a link in the folder (never in a manifest), a path of over 1,024 bytes or a name over 255, and one differing in case or Unicode form (NFD for NFC) are refused, "The page has no such file." A path is not decoded: the app decodes its URL once, and what it asks for must be the manifest's own text. `presented.page`, the manifest's list for the page view, is found and refused exactly as `presented.file` is (the same function, `manifestOf`, a device session refused), names no blob, and is bounded by the page's own limits (about 1.06 MB at most).
- **A phone is handed PNG, JPEG, GIF or WebP alone** by `presented.picture`: a page's snapshot is a PNG, a raster picture's first bytes are checked again as it is sent, and an SVG is refused to a device session with "An SVG picture is shown on the Mac only: it is not sent to a phone. Look at it in pi² on the Mac.": not converted. `presented.list` and `presented.file` refuse a device session in their handlers too, behind `answers.ts`'s refusal.
- **`present.drawn` is bounded and taken once**: its `requestId` must be one this engine sent in a `present.draw` to the very connection answering (a draw is kept with the connection it was sent to), and is dropped once an answer is taken; another connection, an id never asked for and a second answer get `{ answered: false }` and store nothing. The bounds are checked before anything is written: 50 console lines of 500 characters, 20 blocked addresses of 2,048, a reason of 500, a snapshot of 20 MB at most, base64, a PNG by its first bytes, at most 16,384 pixels a side; findings are made one line each. At most 200 draws wait at once (the oldest is forgotten; its page stays pending). A connection that closes takes its draws with it. `present.register` and `present.drawn` are the app's alone (`answers.ts`), so a command on the socket can neither register to be sent pages nor answer for the app.
- **What the agent can make the engine do with files.** It reads only what `read` could, and the item's own name is never a link (`O_NOFOLLOW` holds for the last part of a path; the folders above it are resolved as `read` resolves them). A page's walk is judged on real paths: the home folder, what holds it and `~/Library` are refused unread however the path is written; a folder that became a link is refused before it is listed, and a file reached through one is refused when opened (its folder's real path must be under the page's, and the file the one at its path); no link inside the folder is followed or copied, and the walk stops at 500 files, 50 MB and 2,000 folders. Every stored text is bounded: the item's path 1,024 bytes and 255 a name, the title 120, a caption 400, the question 2,000, a choice 60, an answer in words 20,000 on every route (`inbox.answer` too), a finding 500. It writes only into the data folder's `presented/` (new names, renamed into place) and `$PI2_SCRATCH/presented/`, where a snapshot is written to a new name (`wx`, so never through a link the agent put there) and renamed over the old one, and only if that folder is not a link.
- **What is kept, and how long**: 100 MB a call, 500 MB of distinct files a conversation (what it keeps already is not counted again); removed when the conversation, or the one it is a sub-chat of, is deleted (never on a guess: a conversation the library does not know keeps its folder); cloned to a fork; copied into a backup and back by a restore, links left out.
- **Left open: nothing limits disk use above one conversation.** Every conversation has its own 500 MB, and so has every sub-chat, so an orchestrator with many workers can hold many times that; a backup to another volume copies all of `presented/` in full; a fork on a disk that cannot clone copies its conversation's folder in full. Settings › Storage shows the total (`engine.info`'s `presented`), and no limit or warning is built. Whether to have a data-folder-wide limit, or a warning there, is to be decided before piece 5.
- **Also noted, not changed**: findings are made one line by flattening control characters (C0 and DEL); bidirectional controls (U+202E) and U+2028 stay, as untrusted text in the agent's answer, and the app's card must draw them as plain text. Copying, hashing and writing (up to 100 MB a call), `presentedStorage` on each `engine.info`, and `presented.picture` (up to about 27 MB of base64, not logged, no rate limit) run on the engine's one thread, as `conversation.image` does.

## What the owner decides

1. **The card's look**: takes A, B and C, pictured. Recommended: **A**.
   - **A, Gallery**: a card with a frame, as Needs you's cards; the items side by side in equal columns, each labelled in a corner and captioned under it; the question and its buttons at the foot. Narrow: one item at a time, with the labels as tabs.
   - **B, Filmstrip**: no frame; a heading with the agent's colour, then the pictures large in a row that bleeds to the column's edges and scrolls sideways when they do not fit, big labels under each. Narrow: the items one under another, full width.
   - **C, Stage**: one item large on a stage, with a strip of the items under it to switch (the window in small); the question beside the strip. Narrow: the same, the strip under the stage.
2. **The tool's name**: `present` (recommended: says what it does for the person, and is not mistaken for showing a file in Finder) or `show`.
3. Everything else above is decided, with its reason; the owner may of course overrule any of it.

## The mockups

[presenting/mockups.html](presenting/mockups.html) draws every state with the transcript page's own stylesheet (`app/Web/transcript/transcript.css`) and its classes: open it in a browser, with `#take=A&layout=wide` (or `B`, `C`; `narrow`; `#window`) to see one. The pictures were made from it by a throwaway program that draws it in an offscreen `WKWebView` and takes its snapshot, as `pi2-transcript-check --pictures` pictures the transcript page, in the dark and the light appearance. They are not committed: they are in `app/build/shots/946/` of the worktree that made them, and the page draws them again.

| Picture | What |
|---|---|
| `take-A-wide-dark.png`, `-light` (and `B`, `C`) | In a pane 880 points wide: a card with one picture, a card of three variants, and its second version with a question |
| `take-A-narrow-dark.png`, `-light` (and `B`, `C`) | The same at a phone's 390 points, as the phone marks the page |
| `window-pictures-dark.png`, `-light` | The window on a picture, with its bar, the version, zoom, the background, the strip |
| `window-page-dark.png`, `-light` | The window on a page: the widths, Reload, the network's state, a link it blocked |

## Roadmap

After the owner chooses the look, the pieces, with what each may build on:

1. **The requests named in `answers.ts`** (owner's review): `present.register`, `present.drawn`, `presented.list`, `presented.picture`, `presented.file`, `presented.network`, in their lists and the device lists, with the devices' test. Small, so the owner's review comes first and does not hold the rest.
2. **The engine** (after 1): the tool, the copying and its limits, `pi2.presented`, the Inbox's `choices` and `presentation`, the decision on the wire, asking the app to draw, the requests and the event, backup and fork and delete, `engine.info`'s `presented`, the built-in tool's entry; tests in `engine/test`. Against a stand-in app that draws, so it needs no app.
3. **The transcript page** (alongside 2, against this contract's messages): the card in the chosen look, wide and narrow, picking, `presentedImage` and `expand`; `app/Web/test`.
4. **`PresentedPageView`** (alongside 2 and 3): the sandboxed web view, its scheme, rules and delegates, drawing offscreen for a snapshot; a check program beside `pi2-transcript-check` that loads hostile pages and holds every claim of the security read.
5. **The app** (after 2 and 4, with 3): the bridge's new messages, `present.register` and drawing, the window, the Needs you card's pictures, Settings › Storage's line.
6. **The phone** (after 3): the bridge's `presentedImage`, the lightbox's swiping; the device rows came with 1.
7. **The guide and the docs**: `docs/presenting.md`, the guide's section, transcript.md and architecture.md, and the line in `docs/agents.md` about presenting a copy's pictures; with 5.
8. **The security read** of 4 and 5 together, before release.

Then, later and each on its own: a live page on the phone; an address on this Mac (a preview server's) as an item, live in the window and snapshotted for the card; the newest screenshot or `make_picture`'s pictures as an item; a project's shelf of what was presented, in the hub; presenting in chat mode.

2, 3 and 4 can be built at the same time; 5 joins them; 6 and 7 follow. Only 1 (and any later change to a device's rows) waits for the owner's review.
