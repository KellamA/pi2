# Presenting on the phone: a proposal

*A design proposal for [#1213](https://github.com/KellamA/pi2/issues/1213), piece 6 of [#946](https://github.com/KellamA/pi2/issues/946). Nothing here is built. The owner asked for the proposal first and a build only once they have seen it. The mockups are [iphone-presenting-a.html](iphone-presenting-a.html), [iphone-presenting-b.html](iphone-presenting-b.html) and [iphone-presenting-c.html](iphone-presenting-c.html); open them in a browser (each has a Light button).*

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
