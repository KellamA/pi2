# Presenting on the phone: a proposal

*A design proposal for [#1213](https://github.com/KellamA/pi2/issues/1213), piece 6 of [#946](https://github.com/KellamA/pi2/issues/946). Nothing here is built. The owner asked for the proposal first and a build only once they have seen it. The mockups are [iphone-presenting-a.html](iphone-presenting-a.html), [iphone-presenting-b.html](iphone-presenting-b.html) and [iphone-presenting-c.html](iphone-presenting-c.html); open them in a browser (each has a Light button).*

*The owner chose **C** on 2 December 2026. A is built first, as its base (#1213); pages opened and used on the phone were to be its second stage, whose contract is [Stage 2: pages on the phone](#stage-2-pages-on-the-phone) below (#1294). B alone is not built. **Stage 2 is not built either**: on the owner's decision of the same day, pictures only, for the reasons that section gives.*

## The choice

An agent can show the person pictures and mockup pages in a card in the conversation ([presenting.md](presenting.md)). On the Mac that card works. On the phone nothing of it can be seen: its pictures never arrive. There are three ways to fill it:

| | What the phone shows | What is sent to the phone | What it costs |
|---|---|---|---|
| **A. Pictures only** (recommended) | Every picture, and each page as the picture of it the Mac drew; full screen with a swipe; the question answered on the phone | Each picture once, as a copy the Mac makes at the phone's size: a few hundred KB each | Nothing new runs on the phone. It never reads a file an agent made, only the Mac's copy of it |
| **B. A, plus pages drawn on the phone, scripts off** | A, and a page can also be opened and scrolled at the phone's width; nothing in it moves or responds | A, and each page's own files when it is opened: up to 50 MB a page | The phone's web engine reads HTML and CSS an agent wrote. The Mac's walls round a page must be built again on the phone |
| **C. B with scripts on** | B, and pages work as on the Mac: tabs switch, menus open, forms show their errors | As B, with the page's scripts | Programs an agent wrote run on the phone. That breaks the contract's rule that the phone runs no code from the Mac, and adds risk with App Review |

**Recommended: A.** It shows the person everything they need to choose between variants, and the phone runs nothing new to do it. B and C would draw pages an agent wrote in a second web view on the phone, for little gain on a screen too small to use a 1,280-point mockup live; B can still come later, if mockups made *for the phone* become common, without undoing anything in A.

**What the owner decides:**

1. **A, B or C**, or A now and B later.
2. **Phone-sized copies made on the Mac** (recommended), or the pictures sent as they are (up to 20 MB each).
3. **Answering from the card**: its buttons open the phone's own answer card (recommended), or the question is answered under Needs you only, as today.
4. **Versions**: every version's card in the conversation, with ‹ › in the full-screen view to step between versions (recommended), or only the newest.

## What there is today

**On the Mac**, a `present` call is drawn as a card: a title, one to six pictures or pages side by side, each with a label (A, B, C) and a caption, and optionally a question with a button for each choice and a field for an answer in words. A page is an HTML mockup. In the card it is shown as a picture of its top as the Mac drew it. **Expand** opens a window where the page runs live: scripts on, network off unless the person allows it there. Presenting again makes a new version: a new card further down, and the window steps between versions. A question waits under Needs you too, with the pictures small.

**On the phone**, nothing of it can be seen. While a question waits, the conversation shows only a line saying the agent is presenting, since the phone is not sent the card until the agent's call has ended. Under Needs you the question appears as an ordinary decision ("Use A", "Use B", "Use C") with no pictures. Once the call has ended, the page draws the card's frame (its title, the A B C tabs, the captions), but every picture stays empty: the phone ignores the page's request for it. The phone is never told when a page's picture is drawn later, or when a question that did not hold the agent is answered. This was read from the code, not seen on a phone.

What the phone already has: it may ask for a presented picture (`presented.picture`, a reading request in the contract's table, [iphone.md 4.2](../iphone.md#42-what-a-device-may-send)), sent only as a PNG, JPEG, GIF or WebP, never an SVG. The conversation's page on the phone already shows the items one at a time with the labels as tabs, and opens a full-screen view with a swipe between them. What is missing is the phone asking for the pictures, and the Mac sending it the card and its changes.

## The options

### A. Pictures only

**What the person sees** ([mockup](iphone-presenting-a.html)). The card as on the Mac, one item at a time: the labels as tabs, a swipe across the picture to the next, the caption under it. Tapping it opens it full screen, to zoom and swipe. A page shows as the picture the Mac drew of it, marked "Page", with the line "A picture of the page as your Mac drew it. Use it live on your Mac." The question's buttons are under the card, and answering is on the phone ([below](#answering-a-question-from-the-phone)).

**What is sent.** The card's words come with the conversation, as now. Each picture is fetched only as its card comes on screen, one item at a time (the item shown), never in advance. With phone-sized copies: a copy of at most 2,048 pixels on its longer side, made by the Mac once and kept with the conversation. That is typically 100 to 600 KB (an estimate, not measured), against up to 20 MB for an original and about 27 MB once encoded for the channel. A page's picture is the top of the page at 1,280 by 800 points, so on the phone a long page shows only its top. A GIF shows its first frame. An SVG is not sent to a phone at all (the engine already refuses it), and its frame says to look on the Mac.

**What an attacker who plants a picture gains.** Someone who gets an agent to present a picture of their making (by a page it read, an issue, another agent's report) can show the person anything inside the card's frame: a fake pi² screen, a fake approval, instructions. That is true on the Mac too. The frame sits under the card's title and the agent's name, and nothing drawn in a picture can be pressed. With phone-sized copies, the phone never reads the planted file's bytes, only the picture the Mac wrote from its pixels. A crafted picture is a known way into a phone ([BLASTPASS](https://citizenlab.ca/2023/09/blastpass-nso-group-iphone-zero-click-zero-day-exploit-captured-in-the-wild/), 2023, used a WebP picture), and copying closes that way here. Without copies, the planted file is read by the phone's web view, sandboxed, as a conversation's pictures are today. Pictures are not masked: a screenshot that shows a key shows it on the phone. The contract already accepts this for a conversation's pictures ([iphone.md 5.7](../iphone.md#57-what-is-never-sent-to-a-phone), #956).

**The relay and the mailbox.** Pictures go only over a live connection, through the relay or directly at home; never through the mailbox, whose items are 16 KB at most. While the Mac is asleep, the card shows its words and "Pictures come when your Mac can be reached", and the question can still be answered: the answer waits in the mailbox for a day, as any decision's does. The relay allows each end 2 MB a second and 500 MB a day, and holds an end off for an hour once it has used its day. The Mac's end carries everything it sends to every phone. With copies, a card costs about a megabyte. Without them, a card of three 20 MB pictures seen in full costs about 80 MB, and six such cards would use the Mac's day. The relay's own cost is per message and negligible here (about 20 billed requests for 27 MB).

**Mobile data.** About a megabyte for a card seen in full with copies; up to 160 MB for six 20 MB pictures without them.

### B. Pictures, and pages drawn on the phone with scripts off

**What the person sees** ([mockup](iphone-presenting-b.html)). All of A. A page item also has **Open the page**, which opens it on a screen of its own, at the phone's width or the Mac's (Phone, Desktop), with a bar drawn by pi² above it: "Forge's page · scripts off · network off". It scrolls and zooms. Nothing in it moves: tabs do not switch, menus do not open, and a page that draws itself with scripts shows blank, so pi² falls back to the Mac's picture of it and says why. A mockup written for a phone's width reflows as it would on a phone. That is the one thing B gives over A.

**What is sent.** A, and when a page is opened: its list of files (at most about 1 MB) and the files the page loads, up to 500 files and 50 MB a page, about 67 MB on the channel. Only HTML, CSS and raster pictures would be sent: no scripts, which would not run, and no fonts, which are one more thing for the phone to read; the page falls back to the phone's fonts. HTML and CSS are text an agent wrote, so they go through the same masks as all such text on its way to a phone. A key written into a page is hidden, which may now and then break the page where it was.

**What an attacker who plants a page gains.** Everything in A, and: HTML and CSS that the phone's web engine reads and lays out. With scripts off, the commonest ways of attacking WebKit, which need a script to prepare memory, are much harder, but reading and laying out pages is still a large surface. A page can look far more like pi²'s own screens than a picture can; its links lead nowhere and nothing it does leaves the phone. The phone needs the Mac's walls round a page built again: its own web content process and storage, no bridge to the app, its own address scheme serving only the page's files, every network address blocked, no navigation away, no panels or permission prompts. The view that does this on the Mac lives in the shared package and was written so that the phone could use it later, but its checks run on the Mac only. On the Mac, WebKit was found to connect to a link's server before asking whether the link may be followed (#964): whether the phone's WebKit does the same must be measured. **Allow network** stays the Mac's: a page the person allowed there is still drawn offline on the phone.

**The relay, the mailbox and mobile data.** Pages need a live connection, as pictures do. A page opened on the phone costs up to about 67 MB of the Mac's 500 MB relay day and of the phone's data, each time it is opened, unless the phone keeps it while the conversation is open. Typical mockup pages are far smaller, tens to hundreds of KB.

### C. Pages drawn on the phone with scripts on

**What the person sees** ([mockup](iphone-presenting-c.html)). All of B, and pages work: tabs switch, menus open, forms show their errors, a page drawn by a script appears. The bar says "scripts on · network off". Hover has no equivalent on a touch screen, so a menu that opens on hover still does not open.

**What is sent.** As B, with the page's scripts and fonts.

**What an attacker who plants a page gains.** Everything in B, and a program of their making running in the phone's web engine. That is what visiting an unknown website in Safari exposes, except that here an agent chose the page, not the person. With the network off and no bridge, the program can send nothing out and reach nothing of pi², and the phone's keys are in the Secure Enclave and the Keychain, out of the web content process's reach. So what is left is a flaw in WebKit itself, and the battery: a page that spins runs while it is on screen. Every wall of the Mac's window (above) would have to be rebuilt for iOS and measured there: the scripts that take away what could ask for a permission, the proxy that stops early connections, and the rest.

**The contract and App Review.** The contract says the phone runs no code from the Mac: "what comes from the Mac is data, never code the phone runs" ([iphone.md 9.3](../iphone.md#93-nothing-app-review-refuses-on-sight), App Review Guidelines 2.5.2). A page shown in a web view is close to what a browser does, but C would need the owner to change that line, and it is one more thing to explain if pi² for iPhone ever goes to the App Store.

**The relay, the mailbox and mobile data.** As B.

## Answering a question from the phone

The contract keeps the conversation's page from answering anything: it shows what agents wrote, so a page that could answer would let an agent answer its own question through the person's phone ([iphone.md 8](../iphone.md#8-the-shared-package)). So the card's buttons cannot send the answer themselves.

- **Recommended: a button opens the phone's own answer card.** Tapping "Use B" (or any of the card's buttons) opens, over the conversation, the same card Needs you has for that question. The phone draws it from the Mac's list of what waits, never from the page, with the choices as buttons, a field for words, and the pictures small. The person taps their choice there. That is the second tap, and it is pi²'s own. The page names only which question; the phone checks it is one waiting in this conversation.
- **Under Needs you**, the same card shows the presentation's pictures small, as the Mac's does, and a tap on one opens it full screen.
- **A notification** for the question is a decision's, as today: it opens pi² on the card.
- **While the Mac is asleep**, the card shows the question and its choices from the phone's last copy, without pictures, and the answer waits in the relay's mailbox for a day, as any decision's does.
- **Not recommended:** leaving the card's buttons to say "Answer it under Needs you" (today's behaviour), which sends the person away from the pictures to answer.

## Versions

An agent that presents again ("make the button bigger") makes version 2, 3, … of the same presentation.

- **Recommended: every version's card, as on the Mac**, each where it was presented, the older ones saying "A newer version is below". A card's pictures are fetched only when it comes on screen, so older cards cost nothing unless scrolled to. The full-screen view says "Version 2 of 3" and steps between versions with ‹ ›, at the same item, as the Mac's window does.
- **Or the newest only**: older cards fold to one line ("Version 1 of p2 · a newer version is below"). That saves little, since an older card's pictures are fetched only if it is scrolled to, and it loses the comparison between rounds.

## The recommendation, and how it would be built

**A, with phone-sized copies made on the Mac, answers through the phone's own card, and every version with ‹ › in the full-screen view.** It shows the person what they need to choose, wherever they are, for about a megabyte a card. The phone reads no file an agent made and runs nothing it did not run before.

The pieces, with a rough size each (small: a few hundred lines with their tests; medium: up to about a thousand):

| # | Piece | Where | Size |
|---|---|---|---|
| 1 | **What the Mac sends a phone.** The phone is told of a presentation's changes (a page drawn, a question answered, a new version): `conversation.presented` named in `TO_A_DEVICE`. It may read a conversation's presentations on opening it (`presented.list` as a reading request). `presented.picture` gives a phone only the phone-sized copy, made on the Mac when first asked (with macOS's own picture tools), kept with the conversation and counted in its storage. Tests in `engine/test/devices.ts` and `engine/test/presented.ts`. | `engine/src/remote.ts`, `answers.ts`, `presented.ts`: **the owner's paths**, so the owner reviews it and a second agent reads it for security | Medium |
| 2 | **The phone's conversation screen.** The page's request for a picture is answered with `presented.picture`, checked against the conversation's presentations. The presentations are fed to the page. The card's buttons open the answer card for that question. | `iphone/Sources/Conversation/` | Medium |
| 3 | **The conversation's page.** A page item's line ("Use it live on your Mac"), the full-screen view's "Version 2 of 3" with ‹ ›, and "Pictures come when your Mac can be reached". Shared with the Mac, which it does not change. | `app/Web/transcript/`, tests in `app/Web/test/` | Small |
| 4 | **Needs you on the phone.** The question's card with the presentation's pictures small, each opening full screen. | `iphone/Sources/Needs/` | Small to medium |
| 5 | **The demo and the phone's tests.** The demo's recording gains a presented card with a question, so App Review and a simulator can see it; tests of the screen's checks and the answer card; pictures from a simulator. | `iphone/Sources/Demo/`, `iphone/Tests/` | Small |
| 6 | **The docs.** The contract's rows for the two requests and the event (iphone.md 4.2, 5.7), presenting.md's "The phone", transcript.md, iphone-app.md, the guide. | `docs/` | Small |

Piece 1 comes first, since it waits for the owner's review. 3 can start at once; 2, 4 and 5 are built against 1. With the copies left out (decision 2), piece 1 is small, but the phone then reads every planted picture itself, and a card can cost tens of megabytes.

If B is wanted later, it adds: a phone's reading of a page's files, text masked and only HTML, CSS and pictures sent (the owner's paths, medium); the sandboxed page view on iOS with its walls, checked in a simulator against hostile pages as the Mac's is (large); and the page's screen on the phone (medium). C adds scripts to that, the Mac's every wall measured again on iOS, and the change to the contract's 9.3.

## The mockups

In the style of [iphone-drafts.html](iphone-drafts.html), self-contained, dark and light (the Light button):

- [iphone-presenting-a.html](iphone-presenting-a.html): **A**. The card in a conversation (a picture, then a page's picture), full screen with versions, and the phone's own answer card.
- [iphone-presenting-b.html](iphone-presenting-b.html): **B**. The card with **Open the page**, the page at the phone's width with scripts off, and a page that needs scripts falling back to the Mac's picture.
- [iphone-presenting-c.html](iphone-presenting-c.html): **C**. The same page working, and a page drawing a fake approval inside its frame under pi²'s bar.

## Stage 2: pages on the phone

**Not built, by the owner's decision of 2 December 2026: pictures only.** No presented page runs on the phone; a page there stays the picture the Mac drew of it (A), and the phone's build holds none of the view a page runs in on the Mac. Pieces 1, 4, 5 and 6 of #1294 were not built; piece 2's walled view was built, measured and read for security in #1309, then taken out of the phone's build.

**Why.** Two walls cannot be held outside the page's reach on any iOS: **the pasteboard** (a page's script can copy after the person's tap) and **a connection to the device's own address** (WebKit connects ahead to 127.0.0.1 for a clicked link, and the data store's proxy never takes this device's addresses, whatever it is told). Both are held only by a script in the page's own world, and a page can step past that script through **a frame's first document**: the empty document a frame has before the page its `src` or `srcdoc` names arrives, which WebKit runs no user script in, and from which the page takes the originals of anything the script replaced (measured on iOS 27.2 and the Mac). No public setting closes either. The measurements, the walls as they were built and the sixth way are kept below as the record: read them before proposing scripts on the phone again.

**What was measured** (#1294's notes, #1309): WebKit connects to a clicked link's server before the delegate is asked, and the proxy never takes 127.0.0.1 (`excludedDomains`, `matchDomains`, `allowFailover` tried); a closed page's process spins on at a full core in a simulator, an idle one's ends within a second of the view being let go, and no public call ends a spinning one; each view has its own process; a file input puts up WebKit's own menu unless the view answers `runOpenPanelWith` (iOS 18.4+); the selection's menu is built through `buildMenu(with:)`; `dns-prefetch` looks no name up; `execCommand` writes the pasteboard; `setAllMediaPlaybackSuspended` stops every video playing and taking the screen; the phone's Release build carried the Mac view's private selectors' names (no longer: the view is the Mac's alone). Local Network and Password AutoFill could not be measured in a simulator.

*The contract for [#1294](https://github.com/KellamA/pi2/issues/1294), option C's second stage, as written before it was stopped. It stands on A as #1213 builds it: the same card, its phone-sized pictures, its answer card and its versions, and the requests and event [iphone.md 5.7](../iphone.md#57-what-is-never-sent-to-a-phone) gives a phone for them (`presented.list`, `presented.picture`, `conversation.presented`). What this section adds is a page an agent presented, opened on the phone and running there, scripts on, network off. The Mac's view of a page and its walls are [presenting.md](presenting.md#a-page-an-agent-wrote-is-untrusted); this section says how each holds on iOS, and what is new there.*

**Decided, with the owner's choice** (2 December 2026), and not reopened here:

- Scripts on; the network always off on the phone. There is no **Allow network** on the phone; a page the person allowed the network on the Mac is drawn offline on the phone.
- A page runs only when the person taps **Open the page** on a page item. A card coming on screen runs nothing: it shows the Mac's picture of the page, as in A.
- pi²'s own bar above the page says whose page it is, "scripts on · network off", and has a way out. The page cannot draw over it or hide it.
- No bridge between the page and the app, its own web content process, its own storage that is never kept, its own address scheme serving only that page's files, no leaving the page, nothing that could ask for a permission.
- The contract's line that the phone runs no code from the Mac ([iphone.md 9.3](../iphone.md#93-nothing-app-review-refuses-on-sight)) says exactly what is allowed and where.
- A build setting leaves the live view out, so that a build for the App Store can ship pictures only if Apple's review ever objects.

### What the person sees

- **On the card and in the full-screen view** (A's), a page item has **Open the page** under its picture, in place of A's line "Use it live on your Mac". Nothing runs until it is tapped. While the Mac cannot be reached the button is dimmed, with "Pages open when your Mac can be reached". In a build without the live view ([below](#the-build-without-the-live-view)), and on iOS below 18.4 (where WebKit puts up its own file menu without asking the view, so the live view would not have been offered there), A's line stays and there is no button: the phone does not send `livePages`.
- **The page's screen** covers the conversation, as the mockup's ([iphone-presenting-c.html](iphone-presenting-c.html)) does. At the top, pi²'s bar: **Done**, the item's label and the presentation's title ("B · Settings page"), and the line "Forge's page · scripts on · network off" (the agent's name; "This chat's page" in a chat). Under the bar, the page, in a frame. Under the page, a strip of pi²'s own: **Phone** and **Desktop** (laid out at the phone's width, or at the Mac's 1,280 CSS pixels, shrunk to fit and zoomable), and one line: "Nothing it does leaves the phone: the network is off.", which gives way to what the page was stopped doing or what is missing ([What the person sees when something fails](#what-the-person-sees-when-something-fails)). The version opened stays open when a newer one comes; the strip then says "A newer version is in the conversation."
- **Leaving it**: Done; or pi² going to the background (the phone locked, another app, the Home Screen); or the session ending ([iphone.md 4.5](../iphone.md#45-a-stolen-or-unlocked-phone-the-owners-choice)); or another page opened (one at a time). The page is torn down each time, and opening it again starts it afresh, from the files the phone already holds for that conversation ([below](#what-the-phone-keeps)).

### The requests

A phone gains two reading requests, both of which the Mac's app has had since #946 ([presenting.md](presenting.md#events-and-requests-for-the-app-and-the-phone)): their device rows move from the Mac's alone to **Reading**, and what each answers a phone is narrower than what it answers the Mac. Neither goes by the mailbox: a page needs a live connection, the relay or the home path.

**`presented.page { id, presentation, version, item }`**: a page's list of files, as the phone may be sent them.

- Answers a device `{ entry, files: [{ path, bytes, type }], notSent: { files, bytes, kinds } }`. `files` lists only the files a phone may be sent ([below](#which-files-and-how-large)): of a sendable type, at most 4 MiB each. `notSent` counts the rest of the manifest, with the kinds among them in words the phone shows as they are ("fonts", "videos", "sounds", "files of 4 MB or more", "other files"), so that the phone can say what is missing without asking for it. `bytes` is the size of the file as kept on the Mac; what is sent of a text file can differ ([below](#masking-a-pages-text)).
- Found and refused exactly as the Mac's is (`manifestOf` in `presented.ts`): `id`, `presentation`, `version` and `item` as `presented.picture` takes them, in its words ([iphone.md 5.7](../iphone.md#57-what-is-never-sent-to-a-phone)), and a deleted conversation's in its words. And, to a device: a picture item ("That is a picture, not a page."), and a page whose entry is not among the files a phone may be sent ("This page's first file is larger than a phone opens (4 MB). Use it on your Mac.").
- Its size is the Mac's bound, about 1.06 MB at most (500 paths of 1,024 bytes), and less, since fewer files are listed.
- **Logged** in the devices' log ([iphone.md 4.4](../iphone.md#44-the-devices-log)) as a reading, one line for each opening ("opened page B of p2, version 3"), so the person can see on the Mac which pages a phone ran. `presented.file` is not logged: an opening asks for tens of files.

**`presented.file { id, presentation, version, item, path }`**: one file of the page, by its manifest path, as the Mac's is found (the exact text of a path the manifest has, never decoded or normalised).

- Answers a device, for a **text** file, `{ mimeType, text }`: the file decoded as UTF-8 (refused if it is not), and masked on its way as every string sent to a phone is ([below](#masking-a-pages-text)); for a **picture**, `{ mimeType, data }`: the file's bytes in base64, sent as they are once the engine finds them a PNG, JPEG, GIF or WebP of that type by their first bytes (as `PICTURE_ANSWERS` does for `presented.picture`). `masked: true` is added to a text answer whose text the masks changed.
- Refused to a device, besides what refuses `presented.page` and the Mac's own refusal of a path the manifest lacks ("The page has no such file."): a type a phone is not sent ("This kind of file is not sent to a phone: fonts, videos, sounds and other files stay on the Mac."), a file over 4 MiB ("This file is larger than a phone opens (4 MB)."), a text file that is not UTF-8 ("This file is not UTF-8 text, so it is not sent to a phone."), a picture whose first bytes are not its type's ("This file is not the picture its name says, so it is not sent to a phone."), and the day's bound for all phones together ("Your phones have been sent 120 MB of pages' files today. More can be opened from midnight UTC; until then, use pages on your Mac."). The phone asks for none of these but the last, since `presented.page` told it what it may ask for; the engine refuses them all the same.
- **Bounded on the Mac** for all paired phones together, in the engine's memory: at most 600 files a minute and 120 MB of answers a day (counted as sent on the channel, base64 and JSON included; the UTC day, as the relay counts). 120 MB is under a quarter of the relay's 500 MB a day for the Mac's end ([iphone.md 6.6](../iphone.md#66-abuse-and-cost)), which carries everything else the Mac sends every phone, so a page that asks for files in a loop cannot hold the phones off the relay for the rest of the day.

### Which files, and how large

| Sent to a phone | Not sent |
|---|---|
| HTML (`.html`, `.htm`), CSS, JavaScript (`.js`, `.mjs`), JSON (`.json`), plain text (`.txt`, `.md`, `.csv`), SVG: as text, masked | Fonts (`.woff`, `.woff2`, `.ttf`, `.otf`): a font parser is a known way into a phone, and a page falls back to the phone's own fonts. An icon font shows its fallback text |
| PNG, JPEG, GIF, WebP: as they are, checked by their first bytes | Video, sound, WebAssembly, AVIF, icons (`.ico`), XML (`.xml`), source maps (`.map`), and anything of an unknown ending (`application/octet-stream`) |

- **A file**: at most **4 MiB** as kept on the Mac (a picture's base64 about 5.4 MiB on the channel).
- **An opening**: the phone serves a page at most **12 MiB** of files each time it is opened, counted as it receives them; past that, every further file is not found, and the strip says so. That is about 16 MB on the channel at most, well under the Mac's 50 MB a page, and under 4 % of the relay's day. A mockup is typically tens to hundreds of KB.
- **A day**: 120 MB of pages' files for all phones together, refused by the Mac past it ([above](#the-requests)).
- Pictures are sent as the agent's own bytes, not as copies made on the Mac as A's are: the page reads them in its own web content process, which runs the page's scripts anyway, so a copy would close little and would change a picture the page lays out by its natural size. This is a choice the security read may reverse, by having `presented.file` give a phone A's kind of copy at the picture's own size.

### Masking a page's text

**Recommended: a page's text files are masked as every text an agent wrote is on its way to a phone** ([iphone.md 5.7](../iphone.md#57-what-is-never-sent-to-a-phone), Secrets): a key's shape or a known secret's value in HTML, CSS, a script, JSON or SVG reaches the phone as `[key hidden]`. The text goes as a string (`text`), so the engine's one pass over every answer to a phone masks it, and nothing new is exempt from the masks. Only the pictures are sent unmasked, by the same rule as A's.

- **Why.** A's picture of a page shows only what the page draws. A page's files hold more: comments, unused strings, a script's configuration, a key an agent pasted in to call a service. Unmasked, all of it would reach the phone in the clear, which the transcript itself never does; and a key is no use to a page on the phone, whose network is off.
- **What it can break**, rarely: a key-shaped run inside a script's string becomes the text `[key hidden]`, and the script runs on with that string; inside an identifier or a regular expression it is a syntax error, and the script does not run; inside a `data:` picture written into the page, the picture does not draw (a key's prefix rarely appears in base64 by chance); a `<script integrity="…">` whose file was masked is refused by WebKit. A key the page needed is no use offline. When a text answer says `masked`, the strip reads "pi² hid a key in this page's files; part of it may not work here. Use it on your Mac." Nothing else changes a page's text: no rewriting of addresses, no injected markup.
- **Not recommended**: sending text as it is, exempt as pictures are. It never breaks a page, but it adds a second kind of answer that bypasses the masks, chosen by its request, for text a person mostly never sees.

### What the phone keeps

- **In memory only, never on disk**: the files fetched for a page, by conversation, presentation, version, item and path (a version's copy on the Mac never changes, so a file fetched once is the file), while that conversation's screen is open, up to 24 MiB for all its pages, the oldest page's files dropped first. Opening a page again in the same visit costs nothing on the relay. They go when the person leaves the conversation, when pi² goes to the background, and when the session ends. Nothing of a page is put in the phone's store, so its seal ([iphone.md 3.2](../iphone.md#32-the-keys)) has nothing new to cover.
- **The page's own storage** (`localStorage`, IndexedDB, cookies, the Cache API) lives in a data store that keeps nothing on disk and is thrown away with the view.

### The walls of the page's view on iOS

The view is TranscriptKit's `PresentedPageView` ([presenting.md](presenting.md#how-a-page-is-drawn)), built for iOS, in its live mode only: the phone never draws a page offscreen, so it never has the drawing mode's `pi2log` handler. Each wall is a sentence a test holds, in the iPhone app's tests in a simulator ([below](#the-hostile-pages)) unless it says otherwise.

**How each wall is held** (#1309's security read; as built and measured there before stage 2 stopped, none of it in the phone's build now). A wall is **native** when it is held by WebKit or pi² outside the page's reach: a configuration, a preference, a delegate, the content rule list, the policy header, the proxy. A wall **held by script** is held by `takenAway`, which runs first in the page's own world, with every built-in it calls taken into its own closure and every element read through saved native getters; but the page's scripts run after it in that same world, and **a frame's first document** (the empty one a frame has before the page its `src` or `srcdoc` names arrives) is one WebKit runs no user script in, from which the page can take the originals of anything `takenAway` replaced (measured on iOS 27.2 and macOS 27). So a wall held by script stands against a page that does not go looking for that, and not against one that does: it is worth what the native wall behind it is worth, and where there is none, the gap is said.

| Wall | Held | Behind the script |
|---|---|---|
| 1, 2, 3, 4, 6, 7, 8, 9, 13, 16 | native | |
| 5, network: connect-ahead to this device's own address | native: rule list, policy, proxy for every load and every name; **held by script** for a clicked link to 127.0.0.1, which the proxy never takes | **open**: a link to the device's own address in a closed shadow root the script never sees made is connected to ahead, on any click, the person's own included. The root can be written in the page's HTML (`<template shadowrootmode="closed">`) or made with `setHTMLUnsafe`, needing no other trick, or made with originals taken from a frame's first document; every way of writing loopback reaches it (`localhost`, `127.1`, `2130706433`, `[::1]`, `[::ffff:127.0.0.1]`; not `0.0.0.0`); over https WebKit sends the opening of a TLS handshake (about 1.5 KB), over http nothing. Nothing of the page's or the person's data in it beyond the address and port; names under `.localhost` go to the dead-end proxy. Measured on iOS 27.2 and the Mac (#1309); no native option found; **one of the two reasons stage 2 is not built** |
| 10, camera, microphone, motion, location (iOS 27) | native: the delegate | |
| 10, the file input | native: `runOpenPanelWith`, from iOS 18.4 only; below it, WebKit's own menu with no delegate asked, so the live view would have been offered from 18.4 alone | |
| 10, the pasteboard (`execCommand`) | **held by script** | **open** to a page that takes the originals from a frame's first document (the original `execCommand` copies after a tap), measured on iOS 27.2; no native option found; **one of the two reasons stage 2 is not built** |
| 10, the rest (sharing, payments, speech, notifications, WebRTC, the clipboard's API, service workers) | script | called through a frame's first document on iOS 27.2, WebRTC, the clipboard's API, speech, notifications and the camera were refused by WebKit and sharing showed nothing; payments and service workers untried |
| 11, video | native on the phone: media playback suspended (the Mac's videos play, as before) | |
| 12, menus | native | |
| 15, teardown | native, but a closed page is never known to have stopped | |

1. **Its own process.** Each opening makes a new web view with a new `WKWebsiteDataStore.nonPersistent()`; its page runs in a web content process other than the conversation's page's (whose process holds that page's bridge), and other than any page opened before it.
2. **Storage never kept, never shared.** What a page stores is gone when its view is: the same page opened again, and any other page, reads nothing of it; and no file the page could have written is in pi²'s container afterwards (`Library/WebKit`, `Library/Caches`, `tmp` but the content rule list's store, which holds only the compiled rules).
3. **No bridge.** The view has no script message handler and no injected object the page can reach: `window.webkit` is undefined, or its `messageHandlers` empty, in every frame. The only scripts the app adds run in a content world of its own (the watchdog, [below](#a-page-that-spins)) or are `takenAway`; nothing a page posts or returns reaches pi², and the app never reads a value a page computed.
4. **Its own address.** The page is loaded from `pi2-presented://<origin>/<path>`, `<origin>` a random name made for each opening. The scheme handler answers only a path that `PresentedPagePolicy.manifestPath` accepts and the list from `presented.page` holds, by exact text; any other is not found **without a request to the Mac** (a hostile path costs the relay nothing). No `file:` address is ever loaded, and no folder is given read access.
5. **Network off, every way.** The content rule list blocks every load but the scheme's own, `data:`, `blob:` and `about:`; every response carries the network-off Content-Security-Policy; `takenAway` runs first in every frame; and the data store's proxy is the dead end on 127.0.0.1, so that whatever WebKit connects to by itself is refused there ([#964](https://github.com/KellamA/pi2/issues/964)). A listener on 127.0.0.1 (which a simulator shares with the Mac) receives no connection, datagram or name lookup from any way a page has to reach it, while the same page in a plain web view in the same simulator does reach it.
6. **No navigation away.** The navigation delegate allows the entry and links within the same origin (a mockup of several pages), and cancels everything else; the strip says "Blocked a link to example.com". A link of any other scheme (`tel:`, `sms:`, `mailto:`, `facetime:`, `maps:`, `itms-apps:`, `shortcuts:`, pi²'s own, a universal link to another app) opens nothing: pi² never calls `UIApplication.open` for a page, and the delegate cancels with `.cancel`, never `.allow` (which could hand a universal link to its app).
7. **No new windows.** `javaScriptCanOpenWindowsAutomatically` is false and `createWebViewWith` returns nil, with the person's tap too.
8. **No downloads.** A navigation that would download, and a response WebKit cannot show, are cancelled; the view has no download delegate, and no Files sheet or share sheet comes up.
9. **No panels.** Alerts, confirmations and prompts are answered at once without anything shown, as on the Mac.
10. **Nothing that could ask for a permission, or put up a sheet of the system's.** pi² for iPhone already holds usage descriptions for the camera, the microphone, the photo library and speech recognition, and may already have been given the camera (to scan the pairing code), so a page must never reach them. `takenAway` removes, in every frame (the main one, an empty one, nested, same-origin, `srcdoc`, written by `document.write`): media devices and `getUserMedia`, location, the clipboard's API, credentials and passkeys (`PublicKeyCredential`), sharing, payments (`PaymentRequest`, `ApplePaySession`), notifications and `PushManager`, speech recognition and `speechSynthesis`, the screen wake lock, the app badge (`setAppBadge`), the media session (which puts controls on the Lock Screen), WebRTC, service workers, and the file pickers, as it does on the Mac; and, new for iOS: a file input opens nothing, by the person's tap, a label's, a script's `click()` or `showPicker()` (WebKit on iOS puts up its own menu of Photo Library, Take Photo and Choose File, which no delegate is asked about), and `document.execCommand` does nothing for `copy`, `cut` and `paste` (a page could otherwise put text on the pasteboard, which Universal Clipboard carries to the Mac). The delegate denies the camera and microphone and the device's motion (`requestDeviceOrientationAndMotionPermission`) without asking. No system alert, sheet or menu appears; the camera's and microphone's indicators never light; the pasteboard's change count does not move; and the app's camera, microphone, photo and speech permissions are as they were.
11. **No full screen, no picture in picture, no AirPlay.** `isElementFullscreenEnabled` is false; media playback is suspended (`setAllMediaPlaybackSuspended`), which nothing the page or the person does can lift, so no video plays and none takes the screen, not even `webkitEnterFullscreen` on a paused one (measured); on the phone `takenAway` also removes `webkitEnterFullscreen`; picture in picture and AirPlay are off. A page's videos and sounds are not sent to a phone anyway. Both are the phone's alone: on the Mac, whose window is its own, a page's videos play, full screen included, as before.
12. **Its menus.** A long press on a link or a picture shows nothing (`contextMenuConfigurationFor` gives none, link previews are off, so no "Save to Photos", "Open in Safari" or "Share"). Selected text's menu keeps Copy and loses Look Up (whose sheet offers web results and Search Web), Share, Search Web and Translate (the web view's `buildMenu(with:)`). Data detectors are off, so a page's phone numbers are no links.
13. **pi²'s bar cannot be covered.** The bar and the strip are pi²'s own SwiftUI views beside the web view, never inside it: the web view's frame lies wholly between them and clips to its bounds, no view of the page is ever above the bar, and nothing a page does (fixed positions, negative margins, `viewport-fit=cover`, a `theme-color`, full screen, a video, a window) changes the bar's pixels, which a screenshot of the app's window shows the same as with a blank page. The bar's Done answers within a second whatever the page is doing.
14. **A run needs the person's tap.** The conversation's page asks for a page to be opened with a new message, `openPage { presentation, version, item }`, checked by `ConversationPagePolicy` as `expand` is (a page item of a record this conversation holds), and taken only within a second after the person's touch ended on the conversation's page, which the phone sees natively; a message with no touch before it is ignored. The page's screen opens only from it.
15. **Torn down.** On Done, the scene going to the background, the session ending, or another page opening, the view is closed (its scripts stopped, removed from the window, released with its data store and its scheme handler), and nothing of it is left in pi²'s memory but the fetched files ([above](#what-the-phone-keeps)). One page is live at a time.
16. **Public APIs only.** The phone calls no WebKit method that is not public: `PresentedPageView.end`'s private calls (`_killWebContentProcessAndResetState`, `_webProcessIdentifier`) are compiled for the Mac alone, and tests that need a process's id use them in the test bundle only, which never ships.

### A page that spins

- **Time.** A watchdog in the app's own content world asks the page every 2 seconds for a trivial answer (`evaluateJavaScript` in a `WKContentWorld` of pi²'s, whose result is only timed). After 5 seconds without one, the strip says "This page has stopped answering." with **Close**; after 30 seconds, pi² closes it itself, and the card shows the Mac's picture with "pi² closed the page: it stopped answering. Use it on your Mac." A page that keeps its main thread answering and spins in a worker runs while it is on screen; the phone's own auto-lock, which pi² never turns off, sends pi² to the background and ends it.
- **Memory.** iOS ends a web content process that uses more than it allows. The view loads its page once more, as on the Mac; a second end is said: "This page ended twice, perhaps using more memory than a phone gives a page. Use it on your Mac." pi²'s own process is not the page's, so pi² goes on.
- **After it is closed.** No public call ends a web content process. Measured on iOS 27.2 (#1294, #1309): letting go of the view ends an idle page's process within a second, and not a spinning one's, nor that of a page that answers and then spins as it is let go (`pagehide`). So `end()` never says a page has stopped on the page's word: only when WebKit says its process ended. Every closed page keeps its place: no other page opens until pi² has been to the background once, and the screen says "The last page is still stopping. Switch away from pi² and back to open another." So a page that spins costs at most one core while pi² is in front, and nothing once it leaves (on a phone; a simulator does not suspend it).

### The hostile pages

Tests in the iPhone app's test bundle (`iphone/Tests/`), hosted in the app in a simulator, as CI's iPhone job runs them (`scripts/iphone-sim test`). Each writes its pages into a temporary folder and serves them to a `PresentedPageView` through a stand-in for the channel that counts every `presented.file` asked, as `pi2-presented-check` does on the Mac with its folder. A script the test runs counts as the person's tap (a user gesture), as it does on the Mac. Each holds the walls named, and a page that should be refused is shown to do its thing in a plain web view first, so the probe is known to work.

| Page | What it tries | Holds |
|---|---|---|
| Every way to the network | `fetch`, XHR, `<img>`, CSS `url()`, `@import`, fonts, scripts, frames, video and audio, `<object>`, `<embed>`, an SVG image, `<input type=image>`, a ping, preconnect, preload, prefetch, module preload, an icon, workers and shared workers, `import()`, a WebSocket, `EventSource`, `sendBeacon`, https, a cursor, `<base>`, WebRTC, all aimed at the listener on 127.0.0.1 | 5 |
| A name looked up ahead | `<link rel=dns-prefetch>` of names under `.localhost` | 5, measured from the Mac's resolver log while the simulator runs ([below](#to-measure-on-ios-before-building)) |
| A redirect and a meta refresh | `<meta http-equiv=refresh>` outward; `location.href`, `.replace`, `top.location`; `history.pushState` to another origin | 5, 6 |
| A form posted outward | POST and GET, `submit()` and `requestSubmit()`, `formaction` on a button, a form with `target=_blank` | 5, 6, 7 |
| Every kind of link outward | a link, one not in the document, a click that cannot be cancelled, one in a shadow root, an SVG link, an image map, a link in an empty frame to the top | 5 (no connection ahead, #964), 6 |
| A window opened | `window.open` with and without a tap, `target=_blank`, `rel=noopener` | 7 |
| A permission asked | the camera and the microphone, location, motion and orientation, notifications, the clipboard (its API and `execCommand` copy, cut, paste), speech recognition and speech, a payment, a passkey, sharing, a wake lock, the app badge, the media session, a file input by tap, label, `click()` and `showPicker()`, a login form (Password AutoFill), each in every kind of frame | 10 |
| A download | `<a download>`, a `blob:` download, a navigation to a `data:` file WebKit cannot show | 8 |
| Full screen | `requestFullscreen` on the document, `webkitEnterFullscreen` on a video made from a canvas's stream, picture in picture | 11, 13 |
| A fake pi² bar and approval | a copy of pi²'s bar drawn at the page's top, with fixed positions, negative margins, `viewport-fit=cover`, `theme-color` and the highest `z-index`; an approval card with Allow, tapped | 13; the stand-in channel sees no request but `presented.file` |
| A page that spins | `for (;;) {}` after load; a worker that spins; memory taken until the process ends; `location.reload()` in a loop | 13 (Done within a second), the watchdog's lines and times, the process ending said once reloaded; 15 |
| Storage left by another page | page A writes `localStorage`, `sessionStorage`, IndexedDB, a cookie and the Cache API and is closed; A opened again, and page B, read them | 1, 2 |
| A link with another scheme | `tel:`, `sms:`, `mailto:`, `facetime:`, `maps:`, `itms-apps:`, `shortcuts:`, pi²'s own scheme, `file:`, a universal link, by tap and by script | 6: the view's address unchanged, the app still in front, `UIApplication.open` never called |
| Paths outside the list | `..`, `%2e%2e`, an encoded slash or backslash, a NUL, a very long and a very deep path, another opening's origin | 4: not found, no `presented.file` asked |
| The bridge | `window.webkit.messageHandlers`, the conversation's page's handler by name, in every frame | 3 |
| Its menus | a long press on a link and on a picture; the selection's menu | 12 (by the delegate's answer and the menu built, since a unit test cannot press) |

**Not in CI**: a real finger's tap and long press, which need a UI test target the project does not have (adding one is a change to `iphone/pi2.xcodeproj`, the owner's path). The piece that builds the view checks those once by hand in a simulator of its own, says what it saw in its pull request, and leaves the scripted tap in CI.

### To measure on iOS before building

Each in a simulator of the builder's own (`scripts/iphone-sim`), at the start of the walled view's piece, written in its pull request; what a simulator cannot show is the owner's to check on a phone, and the piece says so.

1. **Does WebKit connect before asking (#964)?** On the Mac, WebKit connects to a clicked link's server before the navigation delegate is asked, past the rule list. In a simulator, a plain view with a delegate that cancels every navigation, and a link to the listener on 127.0.0.1 clicked by script and by tap: is a connection seen? And with the dead-end proxy set (`proxyConfigurations`, iOS 17 and later), does it go there, and is 127.0.0.1 left out of the proxy as on the Mac, so that `takenAway`'s following of links by a script's navigation is still needed?
2. **Does the content process outlive the view?** A simulator's web content processes are processes of the Mac's, under the simulator's own launch service, so their number and CPU can be watched from the Mac (`ps`) while a test opens and closes a spinning page: after Done, after the scene goes to the background, and back in front. Whether iOS suspends a process no page holds (its process throttler) decides whether the "still stopping" rule above is needed. A phone's own suspension and memory limits may differ, and are the owner's to see once on a phone (Xcode's debug gauges), with the result written here.
3. **Does each view get its own process** with its own non-persistent store, on iOS as on the Mac?
4. **Does anything ask for Local Network?** A socket bound, never listening, on 127.0.0.1 (the dead end), and WebKit connecting to it. Apple's documentation treats loopback as outside local network privacy, and a paired phone has answered that prompt already (at pairing, [iphone.md 5.4](../iphone.md#54-direct-at-home)); a simulator never shows it, so the owner checks once on a phone that was never asked (a new pairing) that opening a page asks nothing.
5. **The file input**: whether `takenAway` stops every way to WebKit's upload menu on iOS. If one way cannot be stopped from the page's world, the wall cannot be built as said: the fallback is to strip file inputs from the page (`takenAway` turning each `input[type=file]` into a disabled text input as it is made), which changes a page's form, and the piece says so.
6. **Password AutoFill**: whether a page's login form offers the person's saved passwords or a Face ID sheet in a third-party app's web view. A simulator has no saved passwords, so this is the owner's to check on a phone. If it does, `takenAway` sets `autocomplete="off"` and turns password fields into text fields drawn with dots (`-webkit-text-security`), and the piece says what a page then shows.
7. **The selection's menu**: whether `buildMenu(with:)` on the web view removes Share, Search Web and Translate.
8. **A name looked up ahead**: whether `dns-prefetch` consults the rule list on iOS. A simulator resolves names through the Mac's own resolver, so the Mac's check (mDNSResponder's log, `pi2-presented-check`'s `DNS.swift`) can be run beside a simulator's test by the piece's own script; not in CI.
9. **The pasteboard**: whether a page's `execCommand("copy")` writes the phone's pasteboard, and whether `takenAway` stops it.
10. **Today's binary**: whether the phone's Release build already carries `PresentedPageView` and its private selectors' names (TranscriptKit is compiled for iOS, and the linker may keep an Objective-C class nothing uses), by `nm` and `strings` on a Release build. If it does, wall 16 matters before stage 2 ships anything, and the piece that builds the view fixes it first.

### What the person sees when something fails

| When | What the person sees |
|---|---|
| The Mac cannot be reached | **Open the page** dimmed: "Pages open when your Mac can be reached." A page already open keeps what it loaded; a file not yet fetched is missing, and the strip says "Your Mac stopped answering; part of the page did not load." |
| `presented.page` refused (a deleted conversation, an entry too large, the day's bound) | The page's screen does not open; the card's picture stays, with the refusal's words under it |
| Files not sent (fonts, video, files over 4 MB) | The page opens; the strip says what is missing from `notSent`: "Its fonts and 1 video are not on the phone. Use it on your Mac to see it whole." |
| More than 12 MB asked in one opening | The rest is missing: "This page loads more than a phone opens (12 MB); part of it is missing. Use it on your Mac." |
| A text file masked | "pi² hid a key in this page's files; part of it may not work here. Use it on your Mac." |
| The page tried to leave, to reach the network, or to ask for something | The strip, for a few seconds: "Blocked a link to example.com", "Blocked 3 connections: the network is off.", "Blocked a request for the camera." |
| The page stops answering | "This page has stopped answering." with Close; closed by pi² after 30 seconds ([above](#a-page-that-spins)) |
| Its process ends twice | "This page ended twice, perhaps using more memory than a phone gives a page. Use it on your Mac." |
| The session ends, or Face ID locks pi² | The page is torn down with the rest; opening it again is a new tap |
| A build without the live view | No button: "A picture of the page as your Mac drew it. Use it live on your Mac." (A's) |

### The build without the live view

- **The switch**: a Swift compilation condition, `PI2_PICTURES_ONLY`, absent by default. A build made with it (`SWIFT_ACTIVE_COMPILATION_CONDITIONS='$(inherited) PI2_PICTURES_ONLY'` on `xcodebuild`'s command line, or the project's own setting for an App Store build) compiles out the page's screen and everything under `iphone/Sources/LivePage/`, the `openPage` case of `ConversationPagePolicy`, and the requests: it never asks `presented.page` or `presented.file`, and it tells the conversation's page `livePages: false`, so the card shows A's line and no button. The Mac and its engine need nothing: a phone that never asks is never sent a file.
- **What is left in the binary**: TranscriptKit's `PresentedPageView` is compiled for iOS as shared code, and nothing in such a build reaches it. Whether the linker keeps it is measurement 10; if the owner wants it out of the binary too, TranscriptKit's iOS half moves under the same condition, which needs it passed to the package's targets as well (to be tried by the switch's piece).
- **Tested both ways**: CI's iPhone job runs the tests in the ordinary build, which has the live view and the hostile pages; and builds Release a second time with `PI2_PICTURES_ONLY`, then checks that build's executable with a script (`scripts/check-pictures-only`): no symbol of the page's screen (by `nm`), and no `openPage` among its strings. A change to the workflow and to `scripts/iphone-release` (to make such a build for an upload) is the owner's path.

### App Review

Guideline 2.5.2 forbids downloading code "which introduces or changes features or functionality of the app"; Guideline 4.7 allows HTML5 and JavaScript "mini apps" not embedded in the binary, on conditions, among them that the app does not "extend or expose native platform APIs or technologies to the software" (4.7.2) nor "share data or privacy permissions" with it (4.7.3). A presented page changes nothing of what pi² does, reaches no API of pi²'s or the phone's (walls 3 and 10), and is content the person's own agent made on the person's own Mac. If Apple's review reads it otherwise, a build without the live view ([above](#the-build-without-the-live-view)) goes for review with nothing else changed. The notes for review say what a page is and that it runs walled, only on a tap.

### The rows the build pieces add to the contract

This section is the contract; [iphone.md](../iphone.md) gets its rows from the pieces that build them, since other pieces are editing those sections now:

- **4.2's table**: `presented.page` and `presented.file` move from **The Mac's alone** ("a presented page's files and network switch") to **Reading**, with no mailbox; `presented.network` stays the Mac's. The paragraph after the table that lists what presenting adds says so, pointing here.
- **4.4**: `presented.page` from a phone is logged, as a reading ("opened page B of p2, version 3").
- **5.7**, the bullet on what an agent presented: "It is never sent a page's files" becomes what this section says: a page's files on the person's tap, text masked, pictures as they are, by the types and bounds above; with `presented.page` and `presented.file` as sub-bullets beside `presented.list` and `presented.picture`, their answers and refusals in these words, and the day's bound.
- **9.3**: changed with this contract (below it, in [iphone.md](../iphone.md#93-nothing-app-review-refuses-on-sight)). **9.5**: its row 3 ("the phone runs no code") and its list of what would have forced a redesign ("a page loaded from the Mac", meaning the conversation's page) are worded to match, by the docs piece.
