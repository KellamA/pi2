# Using pi²

This page is for the person using pi². It says what each part of the app is for and how to use it, in the words the app uses. For how pi² is built, see [architecture.md](architecture.md) and [projects.md](projects.md).

## Contents

- [The idea](#the-idea)
- [The window](#the-window)
- [Projects](#projects)
- [The orchestrator and its agents](#the-orchestrator-and-its-agents)
- [The hub](#the-hub)
- [The board's tabs](#the-boards-tabs)
- [Panes](#panes)
- [The side chat](#the-side-chat)
- [The Dashboard](#the-dashboard)
- [Needs you](#needs-you)
- [What the orchestrator may do without asking](#what-the-orchestrator-may-do-without-asking)
- [Rules](#rules)
- [Notes](#notes)
- [Work](#work)
- [Limits](#limits)
- [Schedules](#schedules)
- [Shared: Templates, Activity, Usage and the Archive](#shared-templates-activity-usage-and-the-archive)
- [Chat mode](#chat-mode)
- [Continue with an Agent](#continue-with-an-agent)
- [Away from the window](#away-from-the-window)
- [Your data from before projects](#your-data-from-before-projects)
- [Devices (preview)](#devices-preview)
- [Keys](#keys)

## The idea

pi² is a home on your Mac for AI agents that keep working. Every step an agent takes is saved as it happens, so a crash, a restart or quitting the app does not lose its work: it picks up where it stopped.

Work is organised in **projects**. A project is a folder, an **orchestrator** you talk to, and the **agents** that do the work it hands out. You tell the orchestrator what you want; it plans the work with you, gives each piece to an agent, reads what comes back and tells you what was done. Anything that is yours to decide waits for you under **Needs you**.

For a question that needs no folder and no agents, there is **chat mode**, a plain chat with an assistant.

Connecting models, choosing which show in the menus and the model new agents start on are in [models.md](models.md).

## The window

The sidebar has, from the top:

- **Projects** and **Chat**, the two sides of the window (⌘1 and ⌘2).
- **Search or run a command** (⌘K): finds projects, conversations, agents and messages, and runs any command of the app.
- **Dashboard**, with a count of what needs you across all projects.
- **Projects**: one row each, with a count of what needs you or how many agents are working. The open project unfolds to show the agents working now and its other conversations. **+** makes a new project.
- **Shared**: Templates, Activity, Usage and the Archive, which are not any one project's.
- At the foot, whether the engine is running (and whether it is keeping the Mac awake), the browser, and Settings.

With nothing chosen, the window shows your one project's hub, the Dashboard when you have several, or, with none yet, a page to make your first.

## Projects

A project is made from a folder in one step: **New Project…** (the **+** by Projects in the sidebar), then choose the folder. pi² makes the project, names it after the folder, and gives it an orchestrator. A project can also have no folder; its agents then work in a folder pi² keeps for the purpose.

- **One folder, one project.** A git repository is one project, with its subfolders and worktrees.
- **Rename** or **Archive** a project from its row's menu in the sidebar. An archived project leaves the sidebar and nothing new starts in it; its conversations, agents, rules and notes stay as they were. Restore it from the Archive.
- **Delete** it from its Settings tab. Its conversations keep their history and show in the Archive under its name, but its agents can no longer be started, and their schedules are held. This cannot be undone.
- The project's own row in the sidebar is its orchestrator's: a spinner while it works, a dot while it waits for you, an hourglass while it waits for a provider's limit, and **Stop the Orchestrator** in its menu.

## The orchestrator and its agents

**The orchestrator** is the agent you talk to about the project. It has one conversation with you, which goes on for as long as the project does. It hands work to the project's other agents, keeps the project's work list, and can change the project itself (make an agent, add a rule, change a setting). Each change it makes shows in its conversation as a line with **Undo**.

**The project's agents** each have their own model, instructions, tools and limits. Each piece of work handed to one opens a **sub-chat** of the conversation that handed it out, where you can watch it work and write to it. When it ends, its answer is a **report** to the orchestrator.

**Tool access** is set on the agent's page. **Read files** lets each conversation read, list, find and search in its conversation folder (its worktree, if it has one; or the shared workspace in pi²’s data folder if no folder was chosen), its own scratch folder, and the files pi² gives it, such as reference files. To give it another folder, use **Folders it may read → Add Folder…**, then **Save**. You can remove a folder there too. **Ask first** and **Full access** still allow shell commands; **Tools off** still leaves the file tools off.

**Templates** are agents kept outside any project, under Shared. A project's agents are made from them, or by hand; changing a project's agent changes that project only. When its template changes, **Update from Template…** on the agent's row shows what would change and brings it up to date.

A conversation with the orchestrator that has grown long can be summarised, or started afresh with **Start Fresh…** (from the context meter in the conversation's header). The new conversation begins with the project as it stands: who is working, what waits for you, the reports not yet read and the work, with the project's rules and notes. The old one is kept to read, linked from the new one.

## The hub

Choosing a project shows its **hub**: the conversation with the orchestrator on the left and the **board** on the right.

<p align="center"><img src="images/hero.png" alt="A project's hub: the conversation with the orchestrator on the left, and the board's Now tab on the right, with what needs you, who is working and what finished today" width="820"></p>

- **The bar** above them shows the project's folder and branch, the orchestrator's model and thinking level (changing either changes the orchestrator from its next message), and how much of your plan's week is used.
- **Each panel folds**: ⌥⌘[ folds the conversation, ⌥⌘] the board. With the conversation folded, a strip along the bottom of the board keeps the orchestrator's last words and a field to answer it. A window too narrow for both folds the board by itself, and says so.
- **An agent's conversation** opens in place of the board when you click its row in the sidebar or on the board, with **Back to the Board** to return. Its header has a menu to stop it, rename it, export it, archive it or delete it, and its agent's model and thinking level. A sub-chat's header has **Parent**, for the conversation that handed it its work.
- **New Conversation** on an agent's row in the Agents tab, or ⌘N and a name, starts a conversation with one of the project's agents. For the orchestrator, this is Start Fresh.

Each project opens as you left it: which panels were folded, which tab, and its panes.

## The board's tabs

- **Now**: what needs you, answered in place; who is working now, with what each is doing and for how long, and Stop; and what finished today, marked when the orchestrator has not read it yet. The switch **Reports wake the orchestrator** is here too ([Limits](#limits)).
- **Work**: the project's work list ([Work](#work)).
- **Agents**: the orchestrator, with what it may do without asking; the project's other agents, each with its page, **New Conversation**, **Update from Template…** and **Make Orchestrator…**; **New Agent** and **From a Template**; and the agents the orchestrator removed, with **Restore**.
- **Rules**: the project's rules ([Rules](#rules)).
- **Notes**: what the project's agents keep about it ([Notes](#notes)).
- **Branches**: the git branch each of the project's conversations works on, how it stands, and the worktrees left behind by archived and deleted conversations, with **Refresh**.
- **Settings**: the project's name and folder, its GitHub repository, the orchestrator's model and when its conversation is summarised, whether reports wake it, its limits, its schedules, and archiving and deleting it.

## Panes

The board's side of the hub can be split into panes, so you can watch and write to two or three agents at once beside the orchestrator. **View › Split Right** (⌘D) and **Split Down** (⇧⌘D) add a pane, which offers the project's working agents first, then its other conversations. **Close Pane** (⌃⌘W), **Next Pane** and **Previous Pane** (⌘] and ⌘[), **Even Out Panes** and the ready-made layouts work on them. A conversation opened with ⌥ held, or dragged from the sidebar, goes to a new pane. The board shows in one pane at most; closing the last pane brings it back.

## The side chat

A **side chat** is a place beside the orchestrator to ask about the project without telling the orchestrator: "what is #1264 waiting on?", "why did that pull request's checks fail?", "what did the reader say?". The orchestrator goes on with what it was doing, and its waits are not cut short.

- **To open it**, click the button beside the orchestrator's message field (two speech bubbles, **Ask in a Side Chat**), choose **View › Side Chat** (⇧⌘J), or type "side chat" in the palette (⌘K): **Side Chat** for the project shown, or "*project* › Side Chat" for another, which opens that project's hub with it. It opens as a pane beside the focused one, so the orchestrator's conversation and the board stay in view; in a window too narrow for another pane it takes the focused pane's place, and a line says so. With the board folded, opening it shows the board's side again. When it is open already, each of these puts the keyboard in its field.
- **What it knows.** Before each question it is told how the project stands at that moment (the board, what needs you, who is working, the reports not yet read), what the orchestrator is doing and waiting on, and what the orchestrator has said and done since it was last told: at the first question, the orchestrator's latest summary and its turns since. A folded line in the side chat, "pi² told the side chat how the project stands", opens to what it was given. It has the project's rules and notes, as the orchestrator does.
- **What it can do: read, and nothing else.** It reads the project's work list, pull requests, sub-chats, reports and transcripts. If it has file tools, it can read inside the folder the project had when the side chat opened, and in its own scratch folder. If it opened without a project folder, it has no file tools. It cannot change a file, run a command, keep the work list, hand work over or change the project; asked to, it says what you can do instead. What it spends is the project's, shown on Usage as the side chat's part of the project's day, whatever model it answers on. It is never held back by the project's limits, since what you ask is your own message.
- **Its model** is in the menu beside its message field, with the thinking level where the model offers one: a lighter model than the orchestrator's is often enough to ask how the project stands. The choice is the project's, kept for its next side chat too, and counts from the next question; an answer being written finishes on the model it began with. A project where no model was picked starts on the model last picked for any side chat, and with none picked anywhere on the orchestrator's; a thinking level chosen by itself leaves the model as it was. If the model picked is no longer offered (its provider signed out, or the model removed), the side chat answers on the next of these instead, and a line at its top says so; if none of them is offered, or the model the question was put on is no longer offered and the run can't find it, the failure tells you to sign in again or choose another model.
- **What it never does: tell anyone.** Nothing asked or answered in it reaches the orchestrator or any agent, counts as news, or puts anything under Needs you. Reading a sub-chat's report there does not mark it read.
- **Send to the Orchestrator** on one of its messages, on hover or in its menu, sends that message to the orchestrator as your own, as its message field would (steering it while it works): an answer goes under "From the side chat:". The message is marked **Sent to the orchestrator** while the pane is open. This is the only way anything in the side chat reaches the orchestrator.
- **Stop** in its header stops an answer. Its close button, or **Close Pane** (⌃⌘W) while it has the focus, puts it away: it goes to the Archive, to read or delete, and is not brought back; the next one you open starts empty. A project has one side chat at a time; it comes back with the hub's panes while it is open.
- **On a paired iPhone**, **Side Chat** is a button in the project's hub bar, on every tab, and search finds it as "*project* › Side Chat"; both appear when your Mac's pi² takes side chats from a phone. It opens as a sheet over the hub, at half height: drag it up for the whole screen, or leave it half so the hub stays in reach behind it. Ask in its field just as you would message the orchestrator, with photos or files attached; while an answer is being written you can add to your question, put the next one in, or take back one that is still queued, and **Stop** in its bar stops the answer. Its menu offers **Summarise Earlier Messages**, **Summarise With a Note…**, **Start Fresh Context…** and **Put Away**; a failed summary gets **Try Again…** and **Dismiss**, and when one of your Mac's providers makes it wait, **Carry on with…** names its other models. The model and thinking level are in the menus above the field, chosen from what your Mac offers; providers are signed in there, not on the iPhone. **Done**, or swiping the sheet down, only hides it: open it again and the same side chat is there, still open on your Mac. **Put Away** ends it: it goes to the Archive, where you can read it or delete it but not bring it back, and the next side chat starts empty. Nothing you ask there, and nothing it answers, reaches the orchestrator, until you choose **Send to the Orchestrator** on one of its messages, which is a long press. Its answers bring no notification, so you read them when you next open the sheet, and nothing you asked waits in the Outbox to be sent later. Asking needs your Mac in reach: out of reach the sheet shows what your iPhone kept, says your Mac can't be reached, and turns off its field, **Stop**, the menus and **Put Away**, while what you had typed stays there. One iPhone can start ten fresh side chats an hour, a fresh context among them; past that, ask in the one that is open or wait a while. A side chat that an older pi² opened stays on the Mac: it is not offered on the iPhone, in the Archive or anywhere else.

## The Dashboard

<p align="center"><img src="images/dashboard.png" alt="The Dashboard: three projects, a column each" width="820"></p>

The Dashboard shows the projects you tick under **Projects…**, a column each. A column has, under its header, one line of what needs you, who is working, what finished today and what the project spent today; then what needs you, answered in place; who is working; what finished today; for a GitHub project, the pull requests waiting to be merged; and at the bottom, a window onto the conversation with the orchestrator and a field to message it. **Open** takes you to the project's hub.

The line across the top counts what needs you in all (⌥⌘0 brings the first into view), who is working and what was spent today (which opens Usage), with each subscription's plan windows. **Stop All** stops every run in the projects shown, after asking. Notices that a subscription's limit was reached show under that line, with **Show Usage** and **Dismiss**, and so does the notice that the engine restarted after stopping unexpectedly.

Columns can be dragged into your own order, folded to a narrow strip, and reached from the keyboard: ⌥⌘1 to ⌥⌘9 put the cursor in a column's field.

On iPhone, swipe between watched projects. Tap **Projects** to choose them or drag their handles into your own order. Your iPhone remembers both without changing your Mac’s Dashboard. It forgets them when you unpair or after a week without hearing from your Mac. Each page starts with the Dashboard totals and any plan or restart notices, followed by the project's own summary and spending. **Stop All** asks before stopping the watched projects' runs and is unavailable if your Mac is out of reach. In **To merge**, tap a pull request to open it; the list includes drafts and shows the checks and review so you can see what still needs work.

## Needs you

Everything that waits for you, from every project, is one list. It shows on each project's Now tab, in each Dashboard column, in the menu bar item, in the Dock's badge and as notifications, and as a card in the conversation where the agent asked. Answer it in any of those places; once answered, it is gone from all of them.

- **An approval**: an agent wants to run a command, change a file, use an app, act in the browser, set a schedule or make a worktree. **Allow Once**, **Deny**, or an **Always Allow …** that stops asking for the same thing in that conversation, or for commands that start the same way in that folder ([allowed-commands.md](allowed-commands.md)). The agent waits for your answer, after a restart too.
- **A question**: type an answer. A question an agent asks with **needs you** does not hold it up: it carries on with what does not depend on your answer, and your answer reaches it when you give it. A question it cannot work without holds it until you answer.
- **A decision**: choose one of its buttons, or answer in your own words.
- **More reach**: the orchestrator wants to let an agent do more (full access, an app, a new allowed command), or to raise a limit. Agents can only ask for these. **Allow** makes exactly the change shown; **Refuse** changes nothing.
- **A proposed rule**: **Accept**, **Edit…** or **Refuse**. It shows on the Rules tab too.
- **A start past a limit**: **Start Anyway** or **Leave It** ([Limits](#limits)).
- **A switch that is off**: the orchestrator wants to do something you asked it to ask about first. **Allow Once** or **Deny**.

## What the orchestrator may do without asking

On the Agents tab, under the orchestrator, a switch for each kind of change: start agents, file work, close work, make and change agents, add rules, merge pull requests, release, and go past limits. A new project lets it do the first five without asking, and asks you before a merge, a release or going past a limit. A switch that is off makes each such thing wait for you under Needs you.

**Release** is a policy: nothing pi² does is held back by it, but the orchestrator is told to ask you before releasing anything. Merging is held back only when it is done through pi²'s own work list; an agent that may run commands without asking could still merge with a command of its own.

Whatever the switches say, an agent can only ask for more reach: it cannot give itself or another agent more access, a new app, a new allowed command, or a higher limit.

## Rules

A rule is a line your project keeps to, such as "Never merge without a review by another agent". pi² sends it word for word, in full, to the orchestrator or to every agent, at every request, so it holds however long a conversation runs. Each rule binds the orchestrator or every agent; their order is only the order they are shown in.

On the Rules tab, add a rule, edit one in place, move it, choose whom it binds, or remove it. The tab says about how many tokens the rules add to every request. You can also tell the orchestrator to keep something as a rule: it adds it (or proposes it, if its switch is off), and the change shows in its conversation with Undo.

## Notes

Notes are what the project's agents keep about it as they work: facts, decisions, preferences. They are given to the agents of the project whose memory is on. On the Notes tab you can read, search, correct and remove them, and add your own. A note can be for one agent only; **Share with the Project** gives it to every agent.

## Work

Each project has one work list, on its Work tab. It is kept in one of two ways:

- **Kept by pi²**, the default. **New Work** adds a piece of work; the orchestrator and the agents add to it too.
- **A GitHub repository's issues and pull requests**, once you attach one on the Settings tab. pi² uses the `gh` command, signed in as you, and keeps no token of its own.

Either way, a piece of work is open, in progress, waiting, blocked, done or dropped, and the list is grouped by those, each group folding with a click on its heading. Open a piece to read it, add a note, or act on it: **Give to** an agent (which starts it working on it, in a git worktree of its own when the folder is a repository), **Release**, **Resume**, **Classify**, **Close as Done**, **Close as Dropped**, **Reopen**, **Edit**.

A work item's difficulty tier runs from **Tier 1** (hardest) to **Tier 4** (easiest). Use **Classify** to change it or clear it with **No tier**. The tier does not pick the agent for you.

For a GitHub project, pull requests come first, with their checks and what reviewing agents found. An opened pull request has **Diff**, **Merge** and **Send Back**, which posts your reason on it and gives it to the agent that opened it. If pi² was cut off while writing to GitHub and cannot tell whether the write happened, the Work tab says so: look at the repository, then choose **It Happened** or **It Did Not**.

An agent that lists the work with its `work` tool is given the open issues and the open pull requests, and only a count of the merged and closed ones: it asks for those when it needs them, a page at a time.

## Limits

A project's limits, on its Settings tab, hold back new work, not work already running:

- **Plan window used**: no agent starts while a window of the subscription it would run on is this much used. A new project starts at 90%.
- **Spent today**: no agent starts once the project's conversations, sub-chats included, have cost this much today.

A start past a limit is refused, and a card under Needs you says why: **Start Anyway** starts that one, however much more the project has spent since the card was made, and no other; **Leave It** drops it. If the limit was made tighter since, another limit is now passed, or a new day has begun, the card stays and shows the new reading, for you to decide again. Past a limit, reports do not wake the orchestrator either; they wait for its next turn. pi²'s own **daily budget**, on the Usage page, applies on top, to everything.

**Reports wake the orchestrator** (on the Now and Settings tabs) decides whether a finished piece of work wakes the orchestrator at once, so it can read the report and hand the work on, or waits for its next turn. It is off for a new project; the orchestrator can ask for its own hand-offs to wake it.

## Schedules

A schedule starts a conversation by itself: every day, every week, every few minutes, or once. A project's schedules are on its Settings tab, with **New Schedule…**, **Edit…**, **Run Now**, **Last Run** and **Delete**. Each names one of the project's agents (the orchestrator unless you choose another), and each run is a new conversation of the project, listed with its other conversations. A run with the orchestrator is a conversation of its own, beside the one you have with it.

An agent allowed to schedule its own work can set a schedule when you ask it to check something later; you approve each one before it exists ([schedules.md](schedules.md)). A template's schedules are on its page under Templates.

## Shared: Templates, Activity, Usage and the Archive

- **Templates**: the agents kept outside any project. Open one to change its settings, duplicate it or delete it; **New Template** makes one. A project's agents made from a template keep their own settings until you update them.
- **Activity**: what keeps running apart from the agents: commands an agent left running in the background, each with **Output**, **Open** and **Stop**, and models running on this Mac. The agents at work are on each project's Now tab and on the Dashboard.
- **Usage**: what was spent, by model, by agent, by project today (with what each project's side chat spent of it) and by conversation, the last 14 days, your plan's limits, and the **Daily budget**. Cost is an estimate for models you pay for by use; subscriptions and local models count tokens only.
- **The Archive**: conversations put away, to read (**Open**), **Restore** or **Delete**, and side chats put away, named by their project, to read or delete (a side chat is not restored); archived projects, to restore; and deleted projects, whose conversations can each be put back into the project of their folder with **Restore to a Project…**, which shows first what it would do. pi² can also archive conversations nothing has happened in for a week, a month, three months or a year ([archive.md](archive.md)).

## Chat mode

**Chat** (⌘2) is a plain chat with an assistant, as in ChatGPT or Claude, with nothing to set up: no folder, no agents, no approvals. **New Chat** (⌘N) starts one. Each chat has its own model; the assistant can search the web and read pages unless you turn **Web** off for that chat, and can write a document for you. **Try Again** and **Edit** make new versions of an answer, which you can step between. Chats can be pinned, renamed, searched, archived and deleted. Chat mode has instructions and a memory of its own, in **Settings › Chat** ([chat.md](chat.md)).

## Continue with an Agent

When a chat turns into work, **Continue with an Agent…** (in the chat's header and its menu) hands it to a project: choose the project (or **New Project…**), and the orchestrator or another of its agents, and say what it should do next. To the orchestrator, the chat goes into its conversation as your message; to another agent, it starts a new conversation in the project. The agent is given the chat's messages, files and pictures, and the two conversations link to each other.

On iPhone, choose **Continue with an Agent…** from the chat’s header menu while your Mac can be reached. Choose an existing project and its orchestrator or another agent, then say what to do next, or leave that blank to have the agent read the chat and wait. **Continue** opens the destination. The chat links to it, and a new agent conversation links back to the chat. Making a project from a Mac folder as part of a handoff stays on the Mac.

## Away from the window

- **The menu bar item** shows what needs you and what is running, with a field that asks in a new chat.
- **Quick Ask** (⌃⌥Space, from any app) asks in a new chat and shows the answer in place; **Open in pi²** opens it in chat mode.
- **Closing the window** leaves pi² in the menu bar, and the engine can keep going after you quit.
- **While agents work**, pi² keeps the Mac from going to sleep by itself (the display can still sleep). **Settings › General › Power** turns it off, or on for battery too.

## Your data from before projects

Versions of pi² before projects had a list of agents and a list of conversations. The first time a version with projects only started, it moved everything into projects by itself:

- **A copy first.** Before changing anything, it made a copy of your data in the `backups` folder of pi²'s data folder, `~/Library/Application Support/pi2/backups`, and a notice said where, once, with **Show in Finder**. If the copy could not be made, nothing was moved, a banner said why, and pi² tried again at its next start.
- **Conversations** went into the project of their folder: one project per folder, a repository's subfolders and worktrees with it, and those with no folder into a project named "No folder". Archived conversations stayed archived. Chats stayed in chat mode. Nothing was deleted.
- **Agents** became templates, and each project got its own copy of every agent its conversations used, with the same settings, allowed commands and variables. Each conversation runs as its project's copy.
- **Each project's orchestrator** is the agent of its most recent conversation that handed out work, and that conversation is the orchestrator's; a project with none got a new orchestrator, whose conversation starts the first time you open it. Projects made this way have reports waking the orchestrator, and no limits.
- **An agent's notes** went to each project with a copy of it, for that copy alone, until you share them on the Notes tab.

The copy holds every conversation, agent, project, note, rule and work item, and your settings. It does not hold keys, sign-ins and variables' values (they stay in the Keychain), chat mode's documents, worktrees or downloaded local models. **Settings › Storage › Restore From Backup…** restores it, and replaces everything done since. After a restore, an agent's variable whose value pi² cannot confirm was set for that agent shows “no value” in its settings, and its commands do not get it, until you set it again with **Set Value…** on the Mac. The move cannot be switched back: the old screens are gone, and only a version from before projects, restored from that copy, has them.

## Devices (preview)

**Settings › Devices** is where an iPhone is paired with this Mac, for pi² for iPhone, which is not given out yet. It is a preview: until **iPhone (preview)** is on, the tab holds that switch alone, nothing runs and no device can pair. With it on:

- **Reach from an iPhone** lets paired devices reach this Mac while pi² runs; off, they stay paired and can do nothing. **Reach through pi²’s relay** carries them from any network, encrypted end to end, with the relay’s address and what pi² Remote says of it: connected, connecting, off as you chose, why it cannot be used, why it is down and when it tries again, or that it stopped and the relay’s reason; off, only home and private networks. If the relay says another copy of pi² Remote tried to connect as this Mac, the page says so, as the relay’s word, with what to do. **Find on this network** talks directly at home; **Direct from any address** takes direct connections from any address, not only home and private networks.
- **Pair an iPhone…** shows a code to scan with pi² on the iPhone, good for one iPhone and five minutes, and kept out of screen sharing and recordings. The iPhone then shows six digits: type them on the Mac to pair it. Nothing pairs until they match. If another device tries the same code, the code is closed and you start again. An iPhone with the name and model of one already paired can **Replace** it.
- Each paired device shows when it was paired and last seen, and how. **What It Did…** is its log: every answer and change, connection and refused try, for 90 days. New entries put names and titles on marked lines below the action, as they were at the time. Older entries show a plain action; use **Show Original Wording** on the Mac if you need to see the stored wording, which may contain supplied names. **Rename…** and **Revoke…** are in its … menu. A device this Mac refused five times in ten minutes is suspended until you **Resume** it. When Face ID is set up again on an iPhone, accept the new key only if you did it yourself.
- Lost an iPhone away from the Mac? Erase it with Find My, then revoke it here.
- While a device is connected, the menu bar item and the foot of the sidebar say so (*Alex’s iPhone · through the relay*). With notifications on in **Settings › General**, the Mac also tells you when a device pairs, when its Face ID changes, when it is suspended, and when it widens what agents may do.

On the iPhone, **Search or run a command** on Home finds projects, agents, templates, chats, conversations and messages. Tap the empty search field to see commands such as **New Chat** and **Go to Dashboard**, or type a project and a tab, for example `demo work`. Search can also **Choose Dashboard Projects**, open the **Stop All Runs…** confirmation, or find **Start Fresh…** for a named project. Find **New Agent…** to make a template, add a project name to make an agent in that project, or search for **Duplicate agent** or **New conversation with** and the agent’s name. These do what the original controls do, including asking before stopping runs or starting fresh. If your Mac is out of reach, you can still search names the phone has and open screens such as **Settings** and **Outbox**. Commands that need it say **Needs your Mac**.

On the iPhone, a conversation’s bar has its context meter and a menu, as the Mac’s hub panels have them. The meter offers Summarise; Start Fresh… for a project’s current conversation with its orchestrator, after asking; and Start Fresh Context… and Fork From Last Answer in any other conversation. The menu has Parent in a sub-chat, Web in a chat, the model and thinking level (in a project, the agent’s, for all its conversations), and Export, which opens the share sheet. Tap a project’s name at the top of its hub for the orchestrator’s model and thinking. While your Mac can’t be reached, each says so and does nothing.

As on the Mac, a failed summary offers **Try Again…** or **Dismiss**, and a provider’s wait offers **Carry on with…** to switch models; on iPhone these actions need a reachable Mac and never wait in the Outbox.

On the iPhone, tap **Undo**, **Fork from here** or **Output** in the conversation to open a sheet for that entry. In a chat, **Try Again**, **Edit** and the version arrows work the same way. The sheet’s own buttons act only while your Mac can be reached.

On the iPhone, use **Attach › Choose File** while writing, alongside **Photo Library** and **Take Photo**. Choose a picture, a PDF with readable text, or a text file; pi² sends the text of a document, not the original file. Photos and files go only while your Mac can be reached. From another app, **Save for pi²** in the share sheet saves a draft, with photos and files waiting for at most a day. Open pi² to send it, or tap the reminder if you’ve allowed notifications.

On the iPhone, an issue or pull request opened under a project’s **Work** that your Mac lists only in part, such as a closed one, is read whole by your Mac as it is on the Mac: its text, comments and checks. Reading changes nothing on GitHub, and an iPhone may have 30 read a minute. In **Settings**, **Default model for new agents** chooses from the models your Mac offers now, or the one used last; your Mac’s **What It Did…** lists the change. **Settings › This iPhone › What It Did…** shows this iPhone’s own log, with the same actions and marked names as on the Mac, older entries a page at a time, and never another device’s. The original wording of older entries is only available on the Mac. Providers, keys and which models are offered stay on the Mac.

## Keys

| Keys | Does |
|---|---|
| ⌘1, ⌘2 | Projects, Chat |
| ⌘K | Search or run a command |
| ⌘N | A new conversation with one of the shown project's agents; a new chat in chat mode |
| ⌥⌘[, ⌥⌘] | Fold the conversation, fold the board |
| ⌘D, ⇧⌘D, ⌃⌘W | Split right, split down, close pane |
| ⇧⌘J | The shown project's side chat |
| ⌘], ⌘[ | Next pane, previous pane |
| ⌥⌘0 | On the Dashboard: the first thing that needs you |
| ⌥⌘1 to ⌥⌘9 | On the Dashboard: a column's message field |
| ⌥⌘. | On the Dashboard: Stop All |
| ⌘. | Stop the conversation that has the keyboard |
| ⌃⌘A | Archive the conversation |
| ⇧⌘B | The browser |
| ⌃⌥Space | Quick Ask, from any app |
| Return, Shift-Return | Send, a new line |
