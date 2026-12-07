# Leads and teams: the design

*The design for standing agents, epic [#1352](https://github.com/KellamA/pi2/issues/1352), written in [#1353](https://github.com/KellamA/pi2/issues/1353) and revised once after a second agent's read. Nothing here is built yet. The drawings are in [standing-agents/](standing-agents/index.html): open `index.html` in a browser. Once the owner has agreed this page, the contract (`docs/projects.md`, `docs/iphone.md`) is written first, and the pieces in [the last part](#the-pieces-to-build) are built against it, in waves.*

## In one screen

**A lead is a permanent agent of a project.** It has a job, a conversation of its own that never ends, and a place in the project's tree: it answers to the agent above it, and you can open its conversation and write to it at any time. It can hand work to agents of its own, as the orchestrator does, and it can have leads under it. A lead with its workers, and the leads under it, is a **team**. The orchestrator is simply the lead of the top team: a project with no other leads works exactly as today.

**The feedback inbox.** You connect a mail tool to pi² on your Mac and make a lead from the **Watcher** template: "Feedback, reporting to the Orchestrator. Every ten minutes, look for new mail in the feedback inbox." pi² looks every ten minutes itself, without the model, so a quiet inbox costs nothing. When mail comes, Feedback wakes, reads it, checks the work list for the same complaint, and proposes tickets. Because it reads strangers' words, pi² gives it no shell, no way to change files and no workers, and its words never reach an agent that has tools: each proposal is looked over either by you, or by a separate turn of the Orchestrator that can do nothing but file it, edit it or drop it. What is filed is marked "from Feedback". On the hub you see Feedback in the tree, asleep or awake, with what it proposed today.

**The two repositories.** Your project "Shop" has the Orchestrator at the top and two leads under it: **Web**, in the front end's folder with that repository's issues as its work list, and **API**, the same for the back end. Both read one shared file, the API contract. You tell the Orchestrator "add saved carts". It asks API for the endpoint and Web for the screen, and says Web should wait for API. Each lead files its own issues, hands them to its own workers, reviews and merges its own pull requests, and tells the Orchestrator when its part is done; pi² shows beside that claim whether the pull requests really merged. You talk to the Orchestrator; you can open Web's conversation and talk to it directly whenever you like, and the Orchestrator is told you did.

**What changes in what you see.**

- In the sidebar, under the project, its leads in a tree, each with its working agents beneath it.
- On the hub's board, a **Teams** tab: each lead, what it is doing, what it needs from you, its work, and what it and each of its agents spent today; **New Lead…** with templates.
- Each lead has a page: its job, what wakes it, what it may do without asking (never more than the one above it), its folder, repository and work list.
- Cards under Needs you say who asks: "Web › Worker asks".
- The phone shows and does all of it, with two exceptions listed below for you to agree.

## For the owner to decide

Each has a recommendation, and what happens if you say nothing.

1. **The words.** We call these agents **leads**; a lead with everything under it is a **team**; a lead that reads text from strangers is a **watcher**. Other words considered: "standing agent", "sub-orchestrator". *Recommended:* lead, team, watcher. *If you say nothing:* these words.
2. **Where the tree lives on the Mac.** Drawing A1 puts the tree in the sidebar under the project, with a Teams tab on the board for the numbers; A2 keeps the sidebar as it is and draws the tree as a chart on the Teams tab. *Recommended:* A1, since a lead's working agents then sit right under it. *If you say nothing:* A1.
3. **Who looks over what a watcher proposes, by default.** Either a separate turn of the lead above it, which sees the proposal but can only file it, edit it or drop it, or you yourself. *Recommended:* the lead above's separate turn, since you asked for the one above to look things over; your own look is the safest, and each watcher's page lets you choose it. *If you say nothing:* the lead above's separate turn.
4. **Issues written by people outside the project.** On a public repository anyone can write an issue, and a lead with tools that opens it reads a stranger's words, as the orchestrator does today. pi² could hold such issues back until they are looked over, as a watcher's proposals are. *Recommended:* not in the first version; such issues are marked "from outside" wherever a lead is shown them. *If you say nothing:* marked, not held back.
5. **Leads answering their team's questions for you.** A lead could answer a question or a choice its own workers put to you, so that you are asked less; it can never answer a request to run something or to do more. *Recommended:* off for every lead, turned on by you, lead by lead; the card always says who answered. *If you say nothing:* off.
6. **How far a team may go.** Nothing in a team ever does more than before without you agreeing, whichever way it is asked. But you may still let one worker do more than its lead, for example run commands freely in its own copy of the code, as you can today. The stricter rule would be that no agent in a team may ever do more than its lead. *Recommended:* the first. *If you say nothing:* the first.
7. **A lead with a connected tool (mail, a ticket system).** Such a tool may bring in strangers' words, so a lead that has one becomes a watcher (no shell, no workers) unless you say on the Mac that the tool reads only your own data. The alternative is to make a lead a watcher only when what wakes it brings strangers' words with it; that is less strict, since the lead could then read the mail with its own tools while it has a shell. *Recommended:* the first. *If you say nothing:* the first.
8. **A check that runs a command, added from the phone.** A check runs a command of yours again and again with nobody there. *Recommended:* allowed from the phone, with the Mac telling you, as adding an allowed command from the phone is today; the second reader would keep it to the Mac. *If you say nothing:* allowed, with the Mac telling you.
9. **Calls from outside** (a web service calling pi² when something happens). pi² listens on nothing today, and a check that looks every few minutes covers nearly every case. *Recommended:* not built. *If you say nothing:* not built.
10. **Removing a lead that has leads under it.** The confirmation lists each lead under it and where it goes: up to the lead above, or removed with it. *Recommended:* "up to the lead above" is chosen for each to begin with; nothing moves until you confirm. *If you say nothing:* as recommended.
11. **Starting a lead's conversation afresh by itself** (each night, say). *Recommended:* off for every lead; the Watcher template offers it as a box you can tick. *If you say nothing:* off.
12. **A preview switch.** *Recommended:* teams ship behind a switch in Settings, off by default, until every piece and its phone side is in; then the switch goes. *If you say nothing:* a switch.
13. **Two exceptions to "the phone does everything".** Saying that a connected tool reads only your own data stays on the Mac: it lifts a watcher's limits, as turning on Allow everything does, which is the Mac's alone today. And the side chat stays on the Mac until issue #1364 brings it to the phone. (A page an agent presented stays a picture on the phone, as today.) *Recommended:* agree both. *If you say nothing:* both stand.

## The design

### Words

The existing words hold ([projects.md 1](../projects.md#1-words)): project, orchestrator, agent, template, hub, board, Needs you, sub-chat, report, reach. This design adds:

- **Lead**: a project agent with a permanent conversation and a place in the project's tree. The orchestrator is the lead of the top team and keeps its name.
- **Team**: a lead, the agents it hands work to, its own folder, repository and work list if it has them, and the teams under it. A team is named by its lead: "the Web team".
- **Above** and **under**: the tree's directions. The app never says parent, child or branch (a branch is git's).
- **Watcher**: a lead with a source of outside text. pi² works it out; it is not a setting ([Text from outside](#text-from-outside)).
- **Hand-off**: a piece of work a lead gave a lead directly under it, with a state of its own.
- **Wake-up**: one thing that wakes a lead, shown on its page. **Check**: a wake-up that pi² runs on a timer without the model.
- **Look-over**: deciding what becomes of a watcher's proposal; done by the person, or in a **look-over turn**.
- **Depth**: levels of leads under the orchestrator. The orchestrator is level 0; Web is 1; a lead under Web is 2. The limit starts at 3 and the person can change it. Workers are not levels.

*Turned down:* "standing agent" (says nothing of who answers to whom), "sub-orchestrator" (fits only the two-repository case), "nested project" (ruled out by the owner).

### One tree, with the orchestrator at its top

The orchestrator is the root of the same tree. An existing project is a tree of one and does not change until the person turns teams on, and barely then ([Existing projects](#existing-projects)). What differs between the top and a lead under it:

| | The orchestrator | A lead under it |
|---|---|---|
| Made and removed by | made with the project; never removed | the person (an agent only proposes) |
| Its conversation | the project's (`conversation`, `earlier`), as today | its team's, kept the same way |
| Answers to | the person | the lead above it, and the person |
| Reports | to nobody: the person reads it | up, when work handed down is finished and when asked |
| Without asking | the project's switches, as today | its own, never more than the one above |
| Folder, repository, work list | the project's | its own, or the one above's |
| Changes the project (`project_settings`, `project_rules`) | yes | no: it proposes, with `team` |
| Which agent leads it | `set_orchestrator`, the person's | **Make Lead…** on the team's page, the person's |

*Turned down:* a second kind of thing beside the orchestrator; every tool, page and rule would exist twice.

### What a lead is, in the documents

In plain words, for the contract to name exactly.

- **The team record**, in a new document of teams by project: its id; its lead (a project agent with the role `lead`); the team above (none: the orchestrator's); its current conversation and its earlier ones; its folder (or the one above's); its work list (its own kept by pi², a repository of its own, or the one above's); its own "without asking" switches; its wake-ups; who looks over a watcher's proposals; whether it starts fresh by itself; whether its reports wake the one above; paused or not; when it was removed.
- **The lead agent** is an ordinary project agent: model, instructions (its job), tools, access. One agent leads at most one team.
- **Agents of a team.** A project agent gains the team it belongs to. One with none belongs to the orchestrator's team, which is every agent of every project today. A lead hands work to the agents of its own team.
- **One owner for a folder and for a repository.** Today a folder belongs to at most one project ([projects.md 13](../projects.md#13-decisions-this-contract-made), decision 5). It becomes: a folder belongs to at most one project or team, and a repository is the work list of at most one team, across all projects. So two teams never share a repository's list by accident, and a folder already some project's is refused for a team, with a way to join that project instead ([Existing projects](#existing-projects)).
- **The project's settings** gain the depth limit and nothing else.

**How a lead differs from a sub-chat.** A sub-chat is one piece of handed-over work: made for a task, ended by an answer that is its report, archived. It cannot hand work on (checked: `toolsFor` in `engine/src/main.ts`). A lead's conversation is made once, never ends, is woken many times, answers in its own time, and reports when it chooses to or is asked. A lead's workers are sub-chats as today, and still cannot hand work on: depth comes from leads, never from sub-chats.

### A lead's conversation in the rest of the app

- **One current conversation per lead**, writable; its earlier ones (after Start fresh) are linked and read-only, as the orchestrator's are. Lead authority (the `team` tool, being woken, receiving hand-offs) belongs to the team record's current conversation alone, read at every use.
- **Found where conversations are found**: search, the command palette ("Shop › Web"), the sidebar's tree, the Teams tab, and the Archive under the project for its earlier ones and for a removed lead's. Export writes messages from above, reports and hand-offs as their own lines, saying who sent each.
- **Generic actions cannot change a lead's standing.** Archive and Delete are greyed on a lead's current conversation, as on the orchestrator's today (only **Remove** does that). Auto-archive never touches it. **Fork** makes an ordinary conversation of the same agent, with no lead authority, never woken. Restoring an earlier conversation gives it back as read-only history, never as the current one.

### Tools at each level

Each tool is scoped to the caller's own team, and pi² checks the scope when the call is made, not only when the tool is offered. "Its list" is the work list its team uses.

| Tool | The orchestrator | A team lead | A watcher | A worker (sub-chat) of a lead |
|---|---|---|---|---|
| `project_agents` | for agents of its own team | for agents of its own team, under its own switch | no | no |
| `project_settings`, `project_rules` | as today | no; proposes with `team` | no | no |
| `delegate`, `sub_chats` | to agents of its own team | to agents of its own team | no | no, as today |
| `reports` | its own sub-chats' reports, as today | the same, for its own | no | no |
| `needs_you` | yes | yes | yes, to the person only | yes, as today |
| `team` (new) | `propose` only until the project has a lead; then all of it | yes | `report` only, read by the person only | no |
| `remember`, `forget` | the project's notes, and its team's | the same | no | as today |
| `propose` (new, a watcher's only) | no | no | yes ([Text from outside](#text-from-outside)) | no |

The `work` tool, action by action:

| `work` action | The orchestrator | A team lead | A watcher | A worker of a lead |
|---|---|---|---|---|
| `list`, `show` | every list in the project | its list and the lists under it | its lead's list | its team's list |
| `take`, `release`, `wait`, `block`, `resume`, `finish`, `note` | its list | its list; `note` also on a list under it | no | its team's list, as today |
| `file` | its list | its list, and a list under it | no: it uses `propose` | its team's list |
| `pull_request`, `review`, `update_pull_request` | its list's repository | its list's repository | no | its team's repository, as today |
| `assign`, `close`, `reopen`, `edit`, `classify`, `merge`, `send_back` | its list, under its switches | its list, under its switches | no | no |

**The `team` tool's actions:** `list` (the tree under the caller, each lead's state, its hand-offs); `message` (to a lead directly under the caller, opening a hand-off unless only for information); `report` (to the lead directly above: on a hand-off, or unasked); `ask` (how a hand-off stands); `cancel` (a hand-off the caller gave); `answer` (a question from its team, when allowed: [Questions](#questions-who-asks-and-who-may-answer)); `propose` (a new lead, removing one, a wake-up, a rule for its team, or a change to a lead's settings, each a card for the person). A message to a lead beside the caller, or two levels down, is refused: "Web and API speak through the Orchestrator." `message` is a start by an agent, so it is under the sender's switch to start agents, and passes the project's one admission check.

*Turned down:* `delegate` with `chat`. `delegate`'s definition is sent to every conversation outside projects, which must not change ([projects.md 13](../projects.md#13-decisions-this-contract-made), decision 13); it waits by default, and a lead may be busy for days; and a sub-chat's answer is its report, where a lead's turns are many and a report must be said on purpose.

### What wakes a lead

**Built in:** a message from the person; a message from the lead above; a report from one of its sub-chats or from a lead under it; the answer to a question it put under Needs you; a schedule, which for a lead wakes its own conversation with the schedule's words (for any other agent a schedule still starts a new conversation, as today).

**One way to add the rest.** Every wake-up is three parts, on the lead's page: **when** (at times, on a timer, or on an event); **what the lead is told** (the wake-up's own words, and either *only that it fired* or *what it found*; *what it found* makes the lead a watcher); and **who allowed it**.

| Kind | What pi² does | First build? |
|---|---|---|
| Schedule | Wakes the lead's conversation at its times | Yes |
| Check: a command | Runs an allowed command on a timer, with no model ([Checks](#checks)) | Yes |
| Check: a connected tool | Calls one allowed tool of a connected tool server on a timer, with fixed arguments, with no model, and compares the answer with what it has seen | Yes |
| The work list | A new item, a pull request opened, a label put on, in a list the lead reads: tells the lead the kind, the list and the number, and whether the author is the person, an agent of the project, a collaborator of the repository, or someone outside it. Never a title, a body, a label's words or a name | Yes |
| A change in a folder | pi² watches no folder today. A command check (`git status`) covers it meanwhile | Later |
| An event from a connected tool | pi² takes no events from tool servers today. A tool check covers it by looking | Later |
| A call from outside | pi² listens on nothing; this would need the relay to take calls from anyone for the Mac. Not recommended (decision 9) | Not built |

### Checks

A check is not a tool of the lead's: pi² runs it, on the person's word, and the lead only receives what it says.

- **Allowed one at a time, by the person.** Every check is allowed by the person on a card of its own, including one that comes inside a template, a proposed lead or a lead's proposal, and including one made by the person on the phone (decision 8). The card shows, and the allowing binds, exactly: the command, or the server, the tool and its fixed arguments; the folder, as its real path; the timer; the variables it is given, by name (none unless the person ticks them; never all of the lead's by default); and whether it passes on *what it found* or *only that it fired*. Allow and Deny, no "always", as for schedules today.
- **Asked again when anything it was allowed with changes**: an edit, turning it back on after it was off, the team's folder moving, a ticked variable's name changing, the lead changing teams, a restore.
- **What runs is what was allowed.** At each run, Run Now included, pi² checks the run against what was allowed and refuses one that differs. A command check runs in its folder as a command of the person's, at most one at a time, for at most a minute, its output read to at most 64 KB; it is stopped when its lead is paused or removed or its project archived.
- **A tool check** is bound to the exact tool of the exact server. pi² keeps the tool's definition (its name, description and arguments' shape) as it was when allowed, and the server's own settings, and refuses the call if either has changed since, or if the server now answers under another connection; the person allows it again. A tool check never relies on the server's read-only mark alone: the person allowed that one call.
- **What "new" means.** A command check found something when it exits 0 having printed something, or, if the person chooses, when what it printed differs from the last run. A tool check keeps what it has seen (each item of the answer, by its content) for 30 days, and wakes with what was not seen before. The first run only records what is there, unless the person ticks "wake for what is there now". pi² sees only what the call returns: if the answer was as long as the tool returns, the wake says some may have been missed.
- **Failures.** Three failures in a row stop a check and show why on the lead's page; nothing is woken for a failure.
- **What a quiet check costs:** no model usage. It may still cost what the service it calls charges.

### Text from outside

The rule: **text from a watcher's sources never reaches a model that has tools beyond the narrow ones named here, by any hand-off.** A sentence in a prompt is not enforcement; pi² holds this in what it gives each conversation.

**How a lead becomes a watcher.** pi² works it out from the lead's settings every time they change, and stores nothing that could disagree. A lead is a watcher when it has a source of outside text:

- a check set to pass on *what it found*;
- a connected tool server, unless the person has said on the Mac that it reads only their own data (decision 7);
- later kinds that carry outside text (an event from a tool, a call from outside).

There is no switch to turn it off. Adding a source to a lead with a team, workers or leads under it is refused with the reason: "This brings in outside text, which would make Web a watcher, with no shell and no workers. Make a watcher of its own instead." **Losing its sources does not clear a watcher at once**: its conversation already holds outside text, so it stays a watcher until its conversation starts fresh, which the person does.

**What a watcher may use: an allow-list**, held by pi² when tools are offered and again at each call, not an access level:

- the tools of its connected servers that the person allowed for it on its page, among those the server marks read-only;
- `work` with `list` and `show` on its lead's list, refused for any other action before any of its arguments is read;
- `propose`: a new item for its lead's list, with a title (at most 200 characters) and a text (at most 20,000), and optionally the number of an item on that list it thinks is the same. Text only: no file, no attachment, no path, no other list;
- `team` `report`, whose text goes to the person only;
- `needs_you` `ask`, to the person only.

Nothing else: no shell, files, reference files, code mode, computer use, browser, web, notes, schedules, task list, workers, leads, `ask_user`, allowed commands or Allow everything.

**What the lead above is told.** Only what pi² itself can say: "Feedback proposed 3 items at 08:51", "Feedback reported at 18:00", "Feedback asked the person a question". Never a proposal's words, a report's words, or the watcher's question. The side chat, which has reading tools, sees the same: the watcher's state and counts, not its conversation or proposals.

**The look-over** of each proposal, by one of two routes, chosen on the watcher's page (decision 3):

- **By the person**, on the Teams tab and under Needs you, on the Mac and the phone: File, Edit and File, or Drop.
- **In a look-over turn** of the lead above: pi² runs the same agent, on the same model, in a conversation of its own made for this turn alone, given the proposals as data and offered no tools but four: `file` (as is), `edit_and_file` (a new title and text), `drop` (with a reason) and `leave_for_person`. It has no shell, files, web, notes, work list or messages; it is not woken again; it is kept, read-only, under the watcher on the Teams tab for the person to read. The lead's permanent conversation gets only pi²'s words: "The look-over filed 2 of Feedback's proposals as Shop #231 and Shop #232, and dropped 1."

A proposal is decided once, by whichever comes first (the person may always decide one before the turn does). Filed, it is an item of the lead above's list, labelled "from Feedback", on GitHub too.

**What remains, honestly.** A filed item's text came from outside, and workers with tools will later read it, exactly as an issue on a public repository is read by an orchestrator today: today's exposure, not a new one, and the label travels with it. Likewise, a work-list wake-up gives only the kind, list, number and kind of author, but a later `work show` of an item written by someone outside the project reads that stranger's words, as today (decision 4 asks whether to hold such items back). And an agent with tools that goes and reads outside text by its own action (a web page, a mail through a worker with a mail tool) is as today: it can still only ask for more reach.

### Reach in a tree

- **Switches.** Each lead has the project's switches of [projects.md 8.1](../projects.md#81-what-the-orchestrator-may-do-without-asking) (start agents, file work, close work, make agents, add rules, merge, release, pass limits), plus **answer questions from its team**. What holds is its own switch *and* every switch above it, worked out at each use. Its page shows "Off: the Orchestrator's is off".
- **Narrowing above** takes effect at the next call for everyone under it. Their own values are kept, so turning it back on gives them back. A run under way is not stopped.
- **Widening** (a switch turned on, a wake-up or check, a folder or repository set, a tool server added, a watcher's look-over moved from the person to a turn, a lead made or moved) is the person's alone, as every widening change is ([projects.md 7](../projects.md#7-reach-what-an-agent-can-only-ask-for)). A lead may narrow the switches of leads under it, with Undo.
- **The ceiling.** Nothing in a team widens without the person, by any path: a tool, a template, a proposal accepted, a restore, an Undo, a move in the tree, a change of lead, the preview turned on again. An agent's own settings (access, tools) stay under [projects.md 7.1](../projects.md#71-every-setting-classed), and are not capped by its lead's: a worker given Full access in a worktree, with the person's leave, is how pi² works today (decision 6 offers the stricter rule).
- **A move never widens.** When a lead moves in the tree (a removal moving it up, a restore, joining a project), its own switches are first lowered to what held for it before the move, so nothing it may do grows.
- **These are pi²'s gates, not a sandbox.** An agent with a shell can still do what a command can ([projects.md 11](../projects.md#11-what-the-engine-cannot-check)).

### What the engine checks, and when

Every limit in this design is worked out at the moment of use, never only when it was set:

- at each tool call (the caller's team, its lead's standing, its switches and every one above, whether it is a watcher and its allow-list);
- at each request from the app or a phone;
- at each acceptance of a proposal, a proposed lead, a wake-up or a check (the target still there and as it was, the person's answer for that exact change);
- at each run of a check (the run is the one allowed);
- at each restore, Undo, move in the tree, change of lead and template applied (the whole team under it checked before anything is written);
- at each delivery of a wake (the conversation is still the lead's current one, not paused or removed).

Every switch is read through one place, for every caller: delegating, making agents, work and merging, adding rules, passing limits, and the new `team` `message` and `answer`.

### Questions: who asks, and who may answer

- A question or decision that is the person's goes straight under Needs you, as today, with who asks on the card: "Web › Worker asks", "Feedback asks (reads outside text)". The lead above is told that a question was asked, and for a watcher's, only that.
- **A lead may answer for the person only when the person has turned its switch on** (decision 5; off by default). Then it may answer a **question or decision** put under Needs you by an agent of its own team (its own sub-chats, and leads directly under it: only the closest lead, never one further up), still waiting, not from a watcher, and not marked by the asker as for the person alone. Never an approval, an `ask_user` question (which holds its asker until the person answers), a request for more reach, a proposed rule, lead or check, a limit card, or a proposal.
- **Checked at the claim**: when the lead's answer is taken, pi² checks again, in the same step, that the lead is still the asker's lead, its switch still holds, and the card is still waiting; else nothing is taken.
- **Said as what it is.** The asker's model reads "Answered by Web, your lead, not by the person: …"; the person sees the card leave, and "Answered by Web" in its history. Words change no setting, so no answer can widen what any agent may do.
- **Not the person's act.** The wake an answer makes passes the project's admission check, where the person's own answer does not. A worker whose run has ended gets today's route: the answer goes to the conversation that handed it the work.

### Work across teams

- **Every reference names its list.** An item is "API #45" or "acme/shop-api #45", a pull request "acme/shop-api PR #91", a worktree its repository and branch. Hand-offs, blocked links, labels, proposals and worktrees store the list's id with the number, so a list whose repository changes never retargets an old reference: the new repository is a new list.
- **Who owns a list.** A team uses its own list, or the one above's. A list is owned by the nearest team that has it as its own; that team's lead assigns, closes, classifies and merges on it, under its switches. Agents of a team sharing a list above act on it as ordinary agents. Leads above may read, file and note on a list under them, and hand work over by messaging its lead. The person may do anything.
- **What a lead sees of teams beside it:** their state (working, idle, paused, how many need the person), not their items' titles. Siblings speak only through the lead above (the owner's decision); a lead reading another team's items would be a way round that. The person, and the leads above, see everything.
- **A ticket that needs another team.** Web marks its item blocked, "waits on API", and reports up. The Orchestrator decides and messages API, which files and does the work, and reports. A blocked item naming another list's item is drawn as a link.
- **Pull requests, merging, worktrees.** A team's pull requests open in its repository; its lead merges under its merge switch and every one above; a worker's worktree is made from its team's folder; the Branches tab shows each team's.
- **The shared contract.** A file the person names on both leads' pages, inside one team's folder, given to the other as a reference file to read. That team changes it; the other reads it. That only one writes it is the lead's instructions, not a check: the other team's agents have no write access to that folder unless the person gave it.
- **The roll-up.** The Teams tab: one row per lead, with its state, what it needs from the person, who works, its list's open, in progress and blocked items, its open pull requests, and spending. The Work tab chooses one list, or all, each item named with its list. A list shared by two teams is counted once.

### Delivery: kept, and given once

- **Kept.** A hand-off, a message, a report, a proposal and a check's find are each a record, written in the same step as the tool call or check run that makes it, and found again by its call if that call runs again after a crash. What is to wake a lead waits in the store wakes use today, and is given in the step that submits the wake, once ([wakes.md](../wakes.md)).
- **One admission policy.** Every input to a lead other than the person's own messages and answers is a start: a message from above, a report from below, a lead's answer, a schedule, a check's find, a work-list event, Run Now. Each passes the project's one admission check when it would be given. Past a project limit, it is kept and given when the limit allows, the lead's row saying "held: project limit until 15:30"; no card is made for it, as for reports today. A provider refusing for its own limit is waited for as today, the row saying which provider and until when; teams on other providers carry on. The person's own messages and answers are never held, as today.
- **Nothing folded is lost.** What arrives while the lead is answering comes in one wake, oldest first. A check that finds something again before its last find was given adds it; a wake holds at most 4,000 characters of finds, and the rest is given at the next wake ("and 2 more finds, given next"). A check holding 50 finds not yet given pauses itself and tells the person.
- **A hand-off's states:** open, done, failed, blocked, cancelled by the lead that gave it, ended (its lead was removed). "Done" is the lead's own claim. Beside it pi² shows what it can see: each item the hand-off names, and its state; each pull request that fixes them, and whether it merged and its checks passed. A hand-off open while its lead has been idle a day shows "no report yet" to the lead above, which can `ask`.
- **What a lead is told at each wake** ([projects.md 6.4](../projects.md#64-the-catch-up-and-the-state-block)): the wake itself, after a catch-up of its own team's news (reports not read, leads' reports, the person writing to an agent of its team, its list's changes, cards from its team, a watcher's counts). The person writing to an agent is told to the nearest lead above that agent. A project with no leads gets exactly today's catch-up.
- **Missed while the Mac was off or asleep.** Nothing fires then. When pi² runs again: a schedule that was due runs once, as today; each check runs once, and whatever its call returns that is new is given; the work list is read and compared. The wake says when pi² was last running.
- **The hourly cap** of 30 wakes per conversation holds for every kind; a batch counts once. It moves with Start fresh, as today, and stays with a lead removed and restored.

### Conversations that never end

As the orchestrator's ([projects.md 6.5](../projects.md#65-start-fresh)): summarised at its agent's size; **Start fresh** by the person, refused while it answers or waits on the person, as today; the new conversation begins with a state block of its team and its open hand-offs; what was pending moves with it as the orchestrator's does. Starting fresh by itself, each night or week, is off unless the person turns it on (decision 11).

### Stopping, pausing, removing

**Stop All** is today's: every run in the projects it covers ends, parents first; each stopped conversation is then woken by nothing until the person writes to it or chooses Wake When Done, as after any Stop. **Pause All** is new: every lead of the project is paused, and every run in it ends; nothing in the project starts again until **Resume All**, or the person resumes one lead.

| | Its turn under way | Its checks | Its workers already running | Work it holds | Cards waiting | Wakes that arrive later | How it comes back |
|---|---|---|---|---|---|---|---|
| **Stop** (one lead) | ends | keep running | carry on | unchanged | stay | kept; not given until the person writes or chooses Wake When Done | as after any Stop |
| **Pause** (one lead) | ends | stop | carry on; their reports are kept | unchanged | stay | kept, given at Resume in one wake | **Resume**, or a message from the person (the field says sending resumes it) |
| **Pause Team** | ends, for it and every lead under it | stop, all of them | stopped; their reports are kept | unchanged | stay | kept, each lead's given at its Resume | **Resume Team**, or each lead resumed |
| **Remove** (the person's) | ends | turned off, kept with it for Restore | stopped, those of its earlier conversations too; background commands stopped, as archiving does | released, each in its list: on a list kept by pi², back to open with a note; on GitHub, pi² posts its "Released" comment and takes off its status label, as `release` does, and closes and deletes nothing | withdrawn, as when a conversation is archived | let go: an archived conversation is never woken | **Restore** from the Archive |
| **Remove Team** | as Remove, for each | as Remove | as Remove | as Remove | as Remove | as Remove | each restored |
| **Preview turned off** | each lead's ends | stop | carry on to their end | unchanged | stay under Needs you, named | kept | turned on again: every lead comes back paused, and the person resumes each |

- **Hand-offs.** Removing a lead ends the hand-offs open to it (the lead above is told "ended: Web was removed") and those it gave (each lead under it is told).
- **Leads under a removed lead.** The confirmation lists each, with where it goes (decision 10). One that moves up keeps its own folder, list and rules, with its switches lowered as a move requires.
- **Restore** puts the lead back under the lead it was under (or under the top, if that one is gone, saying so), its switches no more than they were and no more than its new lead above, its checks off until the person allows each again; hand-offs are not reopened, work is not taken back.
- **A release that GitHub did not confirm** is shown under Work as unknown, as today, and the removal says so.

### Existing projects

- **Untouched until asked.** A project with no teams document is a tree of one, all its agents in the orchestrator's team. With the preview off nothing about it changes, byte for byte, which a test checks as `engine/test/sections.ts` does today. With the preview on, its orchestrator is offered `team` with `propose` alone, so that it can propose the first lead.
- **An agent of the project made into a lead**: **Make Lead…** on the Agents tab makes a team for it, its existing conversations staying as they are and a new current one made.
- **Two projects joined.** For someone whose two repositories are already two projects: **Join as a Team…** on a project's Settings tab moves it under another project as a team. Its orchestrator becomes the team's lead, its current conversation the lead's, its agents the team's, its folder, repository and list the team's, its rules the team's rules, its notes the team's notes, its schedules with their agents. Its switches become the lead's own, lowered to no more than the new lead above. Its project is archived, saying where it went. **Make a Project Again** on the team's page undoes it. Ids of agents and conversations do not change.
- **Updates and restarts.** Teams, hand-offs, wake-ups, checks and what they have seen are documents of the engine's, kept across restarts and updates as every document is. Carrying over ([projects.md 9](../projects.md#9-carrying-over)) has nothing to carry: there were no teams before.

### Loops and cost, with no budget for each agent

The project's limits and pi²'s daily budget stay as they are; nothing is limited per agent.

- **30 wakes an hour** for each lead's conversation; past it, what arrives is kept and given later, and the person is told.
- **Two leads waking each other**: after 10 exchanges in an hour without the person, the Teams tab and both conversations say so, with **Pause Both**. pi² refuses nothing beyond the hourly cap.
- **A check that keeps finding something**: one that has found something at each of its last 10 runs is shown so ("it may be finding the same thing each time"), with **Pause Check**. The shortest timer is one minute.
- **Shown, not limited:** what each agent spent today, the lead's own and its whole team's labelled apart, on the Teams tab, each lead's page, the Dashboard and Usage, on the Mac and the phone.

### Rules, notes, side chat, Dashboard

- **Rules.** The project's rules bind as today: a rule for everyone binds every agent in the tree; a rule for the orchestrator binds the orchestrator alone and never becomes everyone's. A team may have rules of its own, binding its lead and everything under it, written by the person on the lead's page; a lead proposes one with `team`.
- **Notes.** The project's notes, as today, and a team's own notes, read by its lead and its team. A watcher keeps none.
- **The side chat** reads the tree: each lead's state, any lead's conversation except a watcher's, and any team's list, within its bounds and masked as today ([projects.md 6.7](../projects.md#67-the-side-chat)). Reading delivers no report and wakes nobody. It stays the Mac's until #1364 (decision 13).
- **The Dashboard's column** counts the whole tree, gains a line of leads, each with its state, and shows each agent's spending today.

### On the Mac

Drawings: [A1](standing-agents/hub-a1.html) and [A2](standing-agents/hub-a2.html) the hub, [B](standing-agents/lead-page.html) a watcher's page, [C](standing-agents/new-lead.html) making a lead.

- **The tree.** A1: in the sidebar under the project, each lead with its working agents beneath it, and the board's Teams tab with the roll-up. A2: the sidebar as today, and the Teams tab drawn as a chart.
- **A lead's conversation** opens in a pane beside the orchestrator's, as an agent's does today, with the lead's page, Pause and Start Fresh in its header; its earlier conversations are linked.
- **A lead's page**: its job; reports to; its team (folder, repository, list, agents, shared files); wake-ups and checks, each with on and off, when it last ran, **Run Now** and wakes this hour; without asking, each switch with what holds above; text from outside, saying plainly whether it is a watcher, why, what it cannot do and who looks over its proposals, with the look-over turns to read; rules and notes for its team; spending; Pause, Remove.
- **Making one**: **New Lead…** with templates: **Watcher** (a tool server, a check, the look-over route, starting fresh by itself as a box left unticked); **Team lead** (a folder and repository, its own list, a worker and a reviewer made with it); **Blank**. Every check and widening setting in a template is shown and allowed one by one before the lead is made. A lead the orchestrator proposed opens the same sheet, filled in, from its card.

### On the phone

Drawings: [D](standing-agents/phone.html). Every screen and act above, at the same time as on the Mac, except the two exceptions of decision 13:

- **The tree**: the hub's More tab, **Teams**, with the Mac's rows; Now grouped by team.
- **A lead's page**, with Run Now, Pause and Resume, Pause Team, Start Fresh, Remove and Restore, its earlier conversations, its rules and notes; its conversation on the phone's conversation screen.
- **New Lead** with the templates; changing switches, wake-ups and checks; shared files named by a path inside the team's folder, which the Mac checks.
- **Needs you**: who asks, "Answered by Web" in a card's history, and both look-over routes: the person's own, and reading a look-over turn.
- **Notifications**: the title names who asks ("Web › Worker needs approval"), the subtitle the project. Details stay hidden on the Lock Screen by default, and every button asks to unlock and opens pi² on the card, as today ([iphone.md 7](../iphone.md#7-notifications)).
- **Work and Branches** by team; **Pause All** and the loop notices; the **Dashboard** and **Usage** with each agent's spending.

**What a paired phone may send** ([iphone.md 4.2](../iphone.md#42-what-a-device-may-send)): each new request is placed by the piece that adds it, with its bounds, its line in the devices' log, and a test of its refusal, as the others are.

| Request | Row |
|---|---|
| `teams.list` | Reading |
| `teams.pause`, `teams.resume`, `teams.startFresh`, `wakeups.runNow` | Messages, starts and stops |
| `wakeups.runNow` with `confirmLimit` | Answers that widen |
| `needs.answer` to a proposal (file, edit, drop), or allowing a proposed team rule | Answers |
| `needs.answer` allowing a proposed lead, wake-up or check | Answers that widen (the Mac tells the person) |
| `teams.make`, `teams.set` when it widens, `teams.restore`, `teams.join`, `wakeups.save` (a command check among them: decision 8) | Changes that widen (the Mac tells the person). A folder only one the Mac offers ([iphone.md 4.2](../iphone.md#42-what-a-device-may-send)), checked again |
| `teams.set` when it narrows, `teams.remove`, `wakeups.delete`, a wake-up turned off | Changes that narrow |
| Saying a tool server reads only one's own data | The Mac's alone (decision 13) |

Writing to a lead is `submit` to its conversation, as today, mailbox included.

### What the contract changes

The decisions of [projects.md 13](../projects.md#13-decisions-this-contract-made) that this design amends, each to be rewritten by the contract:

- **5** (one folder, one project): a folder belongs to one project or team; a repository to one list.
- **9** (new conversations in the project's folder): in the team's folder.
- **10** (a rule binds the orchestrator or everyone): also a team.
- **27** (only the orchestrator gets the tools that change the project): leads get the same tools, scoped to their team.
- **32** (a worker asks in its own name): a lead may answer, when allowed, said as such.
- **33** (a schedule's run is a new conversation): a lead's schedule wakes its own conversation.
- **34** (the side chat): it reads the tree; the phone still gets nothing until #1364.

And what must be kept: **13** (`delegate` unchanged outside projects, tested byte for byte), **4** and **15** (nothing changes outside projects), **17** (Allow everything lifts no switch), **18** (a request checked again when allowed), **20** (every GitHub write an intent, reconciled), **23** (Start fresh's rules), **25** (changes typed, with Undo checked again), **26** (`assign` claims and starts as one step).

### What pi² cannot check, and what could go wrong

- **A lead's job is words.** pi² holds it to its tools and switches, not to its job. A lead can say it is done when it is not; pi² shows what it can see beside the claim, and the lead above and you are the review.
- **A command check runs as you.** pi² runs exactly the text you allowed, but if it runs a script, what the script does can change later without asking.
- **A tool server says which of its tools only read.** A watcher is offered only those you allowed among them, on the server's word. A server that marks a sending tool as reading would let a watcher send.
- **A look-over turn can be fooled** by what it reads. It can only file, edit, drop or leave a proposal for you; what it files is labelled. For strict cases, look over yourself.
- **Filed items are read later by workers with tools**, as any public issue is today.
- **Leads woken often cost money.** Nothing limits a lead by itself; the project's limits and the daily budget do. The Teams tab and the Dashboard show each agent's spending.
- **Nothing runs while the Mac sleeps.** A watcher that must answer within minutes needs the Mac awake. After a sleep, a check sees only what its call returns then.
- **Many work-list wake-ups use GitHub's rate limit**, which all of pi² shares.
- **Two leads can disagree** about the shared file; the lead above, and you, decide.

### Facts checked in the code

- A sub-chat is never offered `delegate` or `sub_chats`: `toolsFor` in `engine/src/main.ts` adds them only when `subChat` is false and there is a target; `toolRefusal` works the list out again. Today's targets come from `engine/src/projectagents.ts`, so scoping them to a team is a change there too.
- An agent's own conversation in a project already hands work to the agents its `delegates` name ([projects.md 5.1](../projects.md#51-who-is-offered-what)).
- `requireSwitch` in `engine/src/projects.ts` reads only the project's switches; there are other guards (`work.ts`, `projecttools.ts` for adding rules, `projectlimits.ts` for passing limits) that must read the same effective switches.
- `work` `assign` puts the issue's text in the worker's first message, and `show` gives its text and notes (`engine/src/work.ts`): which is why filed outside text is today's exposure, said above.
- A schedule's run is a new conversation; an automatic run due while the engine was not running starts once and the next time is counted from then (`engine/src/scheduleruns.ts`).
- Tool servers are started by the engine and kept connected whether or not a conversation uses them (`engine/src/mcp.ts`), but there is no way today for the engine to call one of their tools outside a conversation: tool checks need one, with its own checks. pi² takes no events from tool servers, and nothing in `engine/src` watches folders.
- The hourly cap counts automatic deliveries per conversation over a rolling hour, and arrivals together count once (`engine/src/wakes.ts`).
- The GitHub listing is kept by project and then repository, but what is being read, the record of writes and who opened each pull request each assume one repository per project (`engine/src/github.ts`): per-list routing changes all of these.
- `engine/src/answers.ts`, `devices.ts`, `remote.ts`, `pushes.ts`, `mayanswer.ts`, their tests, and the phone's notification code are on the owner's list in `.github/CODEOWNERS`.

## The pieces to build

The contract comes first, on the owner's word; then the pieces, in the waves below. Each is one pull request of a day or less, updates the docs of what it changes, adds its own tests, and has its phone side in a paired piece. Every piece that adds a request a phone may send places it in the device lists, with its bounds, log line and refusal test ([iphone.md 12.1](../iphone.md#121-who-owns-what-several-issues-share)).

**Protected** pieces touch files on the owner's list in `.github/CODEOWNERS` (`engine/src/answers.ts`, `devices.ts`, `remote.ts`, `pushes.ts`, `mayanswer.ts`, their tests, the phone's notification code). Under the project's standing rule, a second agent's read approves them, then the orchestrator merges. Any other piece that ends up adding or changing a request a phone may send becomes protected too.

**One owner for each shared file.** `engine/src/main.ts`: piece 2 makes the seam where new requests and features register, piece 11 owns the change to the tool gate; the others only register. `engine/src/answers.ts`, `engine/src/devices.ts` and `engine/test/devices.ts`: piece 2 sets the pattern; each later protected piece adds its own rows, one such piece open at a time, in wave order. `engine/src/wakeups.ts`: piece 10; pieces 17, 18 and 19 add modules of their own and register through it. `engine/src/needs.ts`: piece 13; piece 20 adds its kinds through 13's hook. `engine/src/work.ts`: piece 6; pieces 7 and 9 use its interface. `engine/src/orchestrator.ts`: piece 3, then 14, in that order. On the phone, `Teams/` has one folder per screen, and the demo's script and recording belong to piece 41 alone.

| # | Piece | Owns | Depends on | Tested by | How hard | Protected | Paired with |
|---|---|---|---|---|---|---|---|
| 1 | **The contract**: teams in `docs/projects.md` and `docs/iphone.md`: the amended decisions, documents, tools, checks, lifecycle, device rows, parity and its two exceptions; the shared seams | those two pages | the owner's word | a second agent's read | Hard | no | all |
| 2 | **Teams: the document, the preview switch, `teams.list` and the `teams` event**; the registration seam; flat projects unchanged | `engine/src/teams.ts` (new), `state.ts` | 1 | engine test; a project with no teams byte for byte | Hard | yes | 28, 35 |
| 3 | **A lead's permanent conversation**: made with the team, its section, earlier ones, Start fresh, `teams.startFresh` | lead parts of `orchestrator.ts` | 2 | engine test; pending state survives Start fresh | Medium | yes | 31, 36 |
| 4 | **Effective switches and reach**: one place every switch is read; reach classing, typed changes and Undo for team settings; a move never widens | `projects.ts`, reach, changes, `projectlimits.ts` | 2 | engine test: each switch at each depth, drift at commit | Medium | no | 29, 37 |
| 5 | **Tools scoped to a team**: `delegate`, `sub_chats`, `project_agents`, `reports`; one resolver of targets; every route of a conversation | `projectagents.ts`, `extensions.ts` | 3, 4 | engine test: cross-team calls refused | Hard | no | 28, 35 |
| 6 | **Work lists per team, kept by pi²**: every action by level, list-named references, shared lists | `work.ts` | 4, 5 | engine test: the action table, equal numbers in two lists | Medium | no | 33, 39 |
| 7 | **GitHub per list**: routing, listing, the record of writes and who opened each pull request, per repository | `github.ts` | 6 | engine test with a stand-in `gh`, two repositories, a crash | Hard | no | 33, 39 |
| 8 | **Worktrees per repository**: branch and worktree named by repository; made, cleaned up, restored | worktree code | 7 | engine test: one branch name in two repositories | Medium | no | 33, 39 |
| 9 | **The `team` tool and hand-offs**: records and states, strict levels; no waking yet | `teamtool.ts` (new) | 5 | engine test: refusals between siblings and across levels | Hard | no | 31, 36 |
| 10 | **Wake-ups: the store, one admission policy, a schedule waking a lead, `wakeups.save`, `.delete`, `.runNow`** | `wakeups.ts` (new), `scheduleruns.ts` | 3, 4 | engine test with a moved clock and a restart | Medium | yes | 29, 37 |
| 11 | **Watchers**: worked out from settings; the allow-list at offering and at each call; `propose`; what the lead above is told | `watchers.ts` (new), the tool gate in `main.ts` | 5, 6, 9, 10 | engine test: every tool and route refused | Hard | no | 29, 37 |
| 12 | **Delivering messages, asks and reports** through the wake store, given once | `reports.ts` additions | 9, 10, 11 | engine test: offline, limit, restart order | Medium | no | 31, 36 |
| 13 | **Needs you in a tree**: who asks; the switch to answer; the check at the claim; what the asker reads | `needs.ts` | 4, 9, 10 | engine test: every kind a lead may not answer; races | Medium | no | 32, 38 |
| 14 | **Catch-up and state block for a lead**; a project with no leads unchanged | `orchestrator.ts` news | 3, 6, 12 | engine test: exactly-once news | Medium | no | 31, 36 |
| 15 | **Templates**: Watcher, Team lead, Blank as plans, shown and allowed item by item | `teamtemplates.ts` (new) | 2, 4, 11 | engine test: no reach copied unasked | Medium | no | 30, 37 |
| 16 | **Making and changing leads**: `teams.make`, `.set`, Make Lead, a proposed lead accepted, checked as a whole | `teams.ts` | 3, 4, 13, 15 | engine test: stale proposals, device paths | Medium | yes | 30, 37 |
| 17 | **Command checks**: approval card, the run bound to what was allowed, limits, cancelling | `checks.ts` (new) | 10, 11, 13 | engine test with stand-in commands | Hard | yes | 29, 37 |
| 18 | **Tool checks**: the engine's own call of one allowed tool, definition kept and compared, reconnection | `toolchecks.ts` (new), a call in `mcp.ts` | 10, 11, 13 | engine test with a stand-in server that changes | Hard | yes | 29, 37 |
| 19 | **Work-list wake-ups**: kind, list, number and kind of author only | `workevents.ts` (new) | 7, 10, 11 | engine test: no title or body in a wake | Medium | no | 29, 37 |
| 20 | **Proposals and the look-over**: the person's route, the look-over turn with its four tools, filing with the label | `lookover.ts` (new) | 7, 11, 13 | engine test: decided once, either route | Hard | yes | 32, 38 |
| 21 | **Stop, Pause, Pause Team, Pause All, Remove, Restore, preview off**, as the table says | `teams.ts` lifecycle | 8, 14, 16, 17, 18, 19, 20 | engine test: no wake after pause or removal; nothing widens | Hard | yes | 34, 40 |
| 22 | **Loops and spending per agent**: notices; each agent's, each lead's and each team's spending, without counting twice | `wakes.ts`, `projectspend.ts` | 12, 17, 18 | engine test | Medium | no | 34, 40 |
| 23 | **Rules and notes per team**, with Undo | `projectrules.ts`, `knowledge.ts` | 4, 9, 13 | engine test: who is bound, unchanged without teams | Medium | yes | 34, 40 |
| 24 | **The side chat and the Dashboard over the tree** | `sidechat.ts`, Dashboard data | 7, 14, 22, 23 | engine test: bounded, masked, no watcher text, no delivery | Easy | no | 34, 40 |
| 25 | **Pushes say who asks**; Lock Screen rules kept | `pushes.ts` | 13, 20 | engine test of titles and hidden details | Medium | yes | 38 |
| 26 | **Existing projects**: Make Lead from an agent, Join as a Team, Make a Project Again | `teams.ts` adoption | 8, 16, 21 | engine test on an old database, run twice, crash | Medium | yes | 30, 37 |
| 27 | **A lead's conversation in the rest of the app**: search, palette, Archive, export, generic actions refused | library and archive code | 3, 14, 21 | engine test | Medium | no | 31, 36 |
| 28 | **Mac: the tree and the Teams tab** (A1 or A2) | sidebar rows, Teams tab | 2; finished after 6, 14, 22 | test copy | Medium | no | 35 |
| 29 | **Mac: a lead's page** | board page | 28; finished after 4, 10, 11, 17, 18, 22, 23 | test copy | Medium | no | 36, 37 |
| 30 | **Mac: making, editing, joining; a proposed lead's card** | sheets | 15, 16, 17, 18, 26, 28 | test copy | Medium | no | 37 |
| 31 | **Mac: a lead's conversation**: messages, reports, hand-offs and their states, catch-up, earlier ones | transcript entries, pane header | 3, 14, 28 | test copy, `pi2-transcript-check` | Medium | no | 36 |
| 32 | **Mac: who asks, answers by a lead, both look-over routes** | the cards | 13, 20, 28 | test copy | Medium | no | 38 |
| 33 | **Mac: Work and Branches by team** | those tabs | 8, 28 | test copy, two repositories | Medium | no | 39 |
| 34 | **Mac: lifecycle controls, loop notices, Dashboard and Usage per agent, Rules and Notes by team** | those views | 21, 22, 23, 24, 28 | test copy | Medium | no | 40 |
| 35 | **Phone: types, the Teams screen, Now by team** | `iphone/Sources/Teams/` (new), `Hub/` | 2 | phone tests, demo, `--remote` copy | Medium | no | 28 |
| 36 | **Phone: a lead's page, conversation, earlier ones; Pause, Remove, Restore** | `Teams/Lead/` | 35, 3, 14, 21 | as 35 | Medium | no | 29, 31 |
| 37 | **Phone: making, editing, joining; switches, wake-ups and checks** | `Teams/Edit/` | 35, 15, 16, 17, 18, 19, 26 | as 35 | Medium | no | 29, 30 |
| 38 | **Phone: who asks, both look-over routes, notifications** | `Needs/`, `Notifications/` | 35, 13, 20, 25 | as 35, notification tests | Medium | yes | 32 |
| 39 | **Phone: Work and Branches by team** | `Work/` | 35, 8 | as 35 | Easy | no | 33 |
| 40 | **Phone: Pause All, loop notices, Rules and Notes by team, Dashboard and Usage per agent** | `Usage/`, `Dashboard/`, `Board/` | 35, 21, 22, 23, 24 | as 35 | Medium | no | 34 |
| 41 | **The demo: one shared fixture and recording** of a nested project with a watcher, for both clients | the demo's script and recording | 28 to 40 | demo on both | Medium | no | itself |
| 42 | **The whole tree, end to end**: the two-repository path and the watcher path, a restart mid-run, hostile mail, stale phone approvals, limits, existing projects | `engine/test/teamsflow.ts` (new) | 21 to 41 | itself | Medium | no | itself |
| 43 | **The guide**, and the agents' instructions and tool docs | `docs/guide.md` and the rest | 28 to 42 | a second agent's read | Easy | no | its phone part |
| 44 | **The preview switch goes**, on the owner's word after trying it | the switch | 26, 42, 43 | test copy, upgrade with stored teams | Easy | no | the same on the phone |

**Waves.** A piece starts when everything it depends on has merged; "alongside" means only that. Protected pieces in one wave go one at a time through `answers.ts` and `devices.ts`.

1. **The contract**: 1.
2. **The ground**: 2. Unblocks everything.
3. 3 and 4; the Mac's tree (28) and the phone's types and Teams screen (35) as scaffolds on the `teams` event.
4. 5 and 10. Unblocks scoping and every kind of waking.
5. 6 and 9. Unblocks lists and hand-offs.
6. 7, 11 and 13. Unblocks GitHub per list, watchers and questions.
7. 8, 12, 15, 17, 18, 19, 20 and 23. Every source of waking is now guarded by 11 before it can carry outside text.
8. 14, 16, 22 and 25; the Mac's cards (32) and Work (33); the phone's Work (39).
9. 21 and 24; the Mac's page (29) and conversation (31); the phone's cards and notifications (38).
10. 26, 27, 34; the phone's lead page (36) and Pause All, Rules, Notes and Dashboard (40).
11. The Mac's sheets (30) and the phone's (37).
12. 41, then 42, then 43.
13. 44, once the owner has tried it.

The longest chain is 1, 2, 3, 5, 9, 11, 13, 16, 21, 26, 30, 41, 42, 43, 44.
