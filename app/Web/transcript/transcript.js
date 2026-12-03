/*
 * The transcript page. The app sends it the conversation through `pi2.receive(json)`: new entries, the live state
 * (the answer still arriving, tools running), what is waiting on the person, and names only the app knows. The page
 * renders that as one document, so a selection runs across prose, code and tool steps, and sends the person's actions
 * back through the `pi2` message handler.
 *
 * Rows are keyed by entry and call, and each keeps a signature of what it was built from: an update rebuilds only the
 * rows whose signature changed, and a streaming answer re-renders only the blocks of it that changed. Whether a row is
 * open is kept apart from the rows, so it survives their rebuilding.
 *
 * Nothing from the conversation becomes markup: text goes in as text nodes, and links only through PiMarkdown.safeURL.
 */
(function () {
	"use strict";

	const MD = window.PiMarkdown;
	const T = window.PiTools;
	const P = window.PiProjects;
	const C = window.PiClipboard;
	const K = window.PiKeys;
	const Ch = window.PiChat;
	const H = window.PiHistory;
	const Pr = window.PiPresented;
	const char = String.fromCharCode;
	const ELLIPSIS = char(0x2026);
	const RSQUO = char(0x2019);
	const LDQUO = char(0x201c);
	const RDQUO = char(0x201d);

	// MARK: - Bridge

	function post(message) {
		try {
			window.webkit.messageHandlers.pi2.postMessage(message);
		} catch {
			// Not inside the app (a browser, while developing): nothing to send to.
		}
	}

	// MARK: - State

	let revision = 0;
	const revisions = new WeakMap();
	const rev = (object) => (object ? revisions.get(object) ?? 0 : 0);
	const stamp = (object) => {
		revisions.set(object, ++revision);
		return object;
	};

	const items = new Map();
	let order = [];
	const results = new Map();
	let live = { busy: false, partial: null, tools: new Map(), retrying: false, setup: null };
	let liveRevision = 0;
	let inbox = new Map();
	/** The changes made in this conversation of a project (3.12), by their number, and the needs waiting from it. */
	let changes = new Map();
	let needs = new Map();
	/** What each need asked, kept after it leaves the list, so the line it becomes can still say it. */
	const knownNeeds = new Map();
	/** An Undo or an answer on its way, by change number or need id. */
	const undoing = new Set();
	const answering = new Set();
	/** What the engine refused, by change number or need id, in its own words. */
	const refusals = new Map();
	/** How each need that has been answered was answered, from the wake markers the engine wrote (the kind `answer`). */
	let answered = new Map();
	let names = { conversationId: 0, agentName: "", mcp: {}, agents: [], apps: {}, folder: false, sideChat: null };
	let namesRevision = 0;
	/** Rows the person opened or closed, by key; rows they never touched follow their default. */
	const opened = new Map();
	/** Pictures by "entry/index": { state: "loading" | "ready" | "failed", url }. */
	const pictures = new Map();
	/** What `present` calls showed (#946): the conversation's presentations by id, as the app sends them (`presented`). */
	let presented = new Map();
	/** Their pictures, and the snapshots of their pages, by "p2/3/0", as `pictures` keeps the entries'. */
	const presentedPictures = new Map();
	/** On a phone, the item each card shows, by call. */
	const presentShown = new Map();
	/** The present questions answered from this page and not yet heard back about, by need. */
	const presentAnswering = new Set();
	/** Whether the phone's view marked the page (TranscriptLayout.phone), which it does before any script runs. */
	const NARROW = document.documentElement.classList.contains("narrow");
	const TOUCH = document.documentElement.classList.contains("touch");
	/**
	 * On a phone, whether the phone told the page its Mac is out of reach (`macReachable: false`), so that presented
	 * pictures are not asked for and their frames say when they come (#1213). Never on the Mac, whose page is not narrow.
	 */
	let outOfReach = false;
	/**
	 * On a phone, whether the phone said it opens presented pages itself (`livePages: true`, #1294), so that a page item
	 * has Open the page; until it does, and in a build without the live view, the card says the page runs on the Mac.
	 */
	let livePages = false;
	let rendered = false;
	/** A chat's own controls and what they need (chat.js); nothing for an agent's conversation. */
	let chat = Ch.NONE;
	let chatRevision = 0;
	/** The person's message being edited, and what the field holds so far: { id, text }, or null. */
	let editing = null;
	/** The answer whose list of models for Try Again is open, or null. */
	let menuFor = null;
	/** How many entries older than those the page has are still to come (#380). */
	let earlier = 0;
	/**
	 * Whether the conversation has entries older than all the app has, which the page asks for when the reader nears its
	 * top; whether the app is asking for them; and whether this page asked and has not heard back yet (#440).
	 */
	let more = false;
	let loading = false;
	let asked = false;
	/** A turn's Copy or Save waiting for the start of the turn to come: the answer that ends it, and what to do then. */
	let wanting = null;
	/** Whether rows go above those on screen in the next drawing, which then keeps what is on screen in place. */
	let above = false;
	/** The space under a pixel at the top of the page that keeps rows put above to a fraction of a pixel (H.settle). */
	let sliver = 0;

	const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	const str = (value) => (typeof value === "string" ? value : "");

	function receive(json) {
		let message;
		try {
			message = JSON.parse(json);
		} catch {
			return;
		}
		if (!isObject(message)) return;
		let follow = false;

		const waiting = earlier > 0 || loading || asked;
		if (message.reset === true) {
			if (NARROW) closeLightbox();
			items.clear();
			order = [];
			results.clear();
			changes = new Map();
			needs = new Map();
			knownNeeds.clear();
			refusals.clear();
			undoing.clear();
			answering.clear();
			presented = new Map();
			presentAnswering.clear();
			asked = false;
		}
		// What `present` calls showed, as stored (#946): only the records that changed come, each whole.
		if (isObject(message.presented)) {
			for (const record of Pr.readRecords(message.presented.records)) {
				const previous = presented.get(record.id);
				if (previous && JSON.stringify(previous) === JSON.stringify(record)) continue;
				presented.set(record.id, stamp(record));
				// An answer heard back about frees its card from waiting on this page.
				for (const version of record.versions) {
					const question = version.data && version.data.question;
					if (question && question.answer) presentAnswering.delete(question.need);
				}
			}
		}
		// The phone's word on its Mac (#1213): out of reach, presented pictures wait; reached again, those that did not come
		// are asked for again as their frames come on screen. The Mac's page reads nothing of it.
		if (NARROW && typeof message.macReachable === "boolean" && message.macReachable === outOfReach) {
			outOfReach = !message.macReachable;
			if (!outOfReach) for (const [key, picture] of [...presentedPictures]) if (picture.state !== "ready") presentedPictures.delete(key);
		}
		if (NARROW && typeof message.livePages === "boolean") livePages = message.livePages;
		if (isObject(message.history)) {
			more = message.history.more === true;
			loading = message.history.loading === true;
			asked = false;
		}
		// Entries older than the first the page has: they go above it, oldest first.
		if (Array.isArray(message.older)) {
			const older = message.older.filter((item) => isObject(item) && Number.isInteger(item.id) && typeof item.kind === "string");
			const next = H.prepend(order, items, older.map((item) => item.id));
			const added = new Set(next.added);
			for (const item of older) {
				if (!added.has(item.id)) continue;
				added.delete(item.id);
				items.set(item.id, stamp(item));
				if (item.kind === "tool" && typeof item.callId === "string") results.set(item.callId, item);
			}
			order = next.order;
			if (next.added.length > 0) above = true;
		}
		if (Number.isInteger(message.earlier) && message.earlier >= 0) earlier = message.earlier;
		// The line at the top that says more is coming goes or comes above what is on screen too.
		if (waiting !== (earlier > 0 || loading || asked)) above = true;
		if (Array.isArray(message.items)) {
			for (const item of message.items) {
				if (!isObject(item) || !Number.isInteger(item.id) || typeof item.kind !== "string") continue;
				if (!items.has(item.id)) order.push(item.id);
				items.set(item.id, stamp(item));
				if (item.kind === "tool" && typeof item.callId === "string") results.set(item.callId, item);
				// Sending a message always brings the reader back to the bottom.
				if (item.kind === "user" && rendered && message.reset !== true) follow = true;
			}
		}
		if (isObject(message.live)) {
			const tools = new Map();
			for (const tool of Array.isArray(message.live.tools) ? message.live.tools : []) {
				if (!isObject(tool) || typeof tool.callId !== "string") continue;
				const key = JSON.stringify([tool.status, tool.output, tool.details, tool.startedAt, tool.lastOutputAt]);
				const previous = live.tools.get(tool.callId);
				const next = { ...tool, key };
				if (previous && previous.key === key) revisions.set(next, rev(previous));
				else stamp(next);
				tools.set(tool.callId, next);
			}
			const partial = isObject(message.live.partial) ? message.live.partial : null;
			const setup = isObject(message.live.setup) && typeof message.live.setup.run === "string" ? { run: message.live.setup.run, output: str(message.live.setup.output) } : null;
			if (setup && live.setup && live.setup.run === setup.run && live.setup.output === setup.output) revisions.set(setup, rev(live.setup));
			else if (setup) stamp(setup);
			live = {
				busy: message.live.busy === true,
				partial: partial && {
					text: str(partial.text),
					thinking: str(partial.thinking),
					toolCalls: Array.isArray(partial.toolCalls) ? partial.toolCalls.filter((call) => isObject(call) && typeof call.callId === "string") : [],
				},
				tools,
				retrying: message.live.retrying === true,
				setup,
			};
			liveRevision = ++revision;
		}
		if (Array.isArray(message.inbox)) {
			const next = new Map();
			for (const entry of message.inbox) {
				if (!isObject(entry) || typeof entry.id !== "string" || typeof entry.callId !== "string") continue;
				const previous = inbox.get(entry.callId);
				if (previous && JSON.stringify(previous) === JSON.stringify(entry)) next.set(entry.callId, previous);
				else next.set(entry.callId, stamp(entry));
			}
			inbox = next;
		}
		// The changes made in this conversation (3.12): each drawn where the tool call that made it is.
		if (Array.isArray(message.changes)) {
			const next = new Map();
			for (const change of P.readChanges(message.changes)) {
				const previous = changes.get(change.id);
				if (previous && JSON.stringify(previous) === JSON.stringify(change)) next.set(change.id, previous);
				else next.set(change.id, stamp(change));
				// A line that no longer offers Undo takes the waiting off the one on its way to it.
				if (!change.canUndo) undoing.delete(change.id);
			}
			changes = next;
		}
		// The reach requests and proposed rules waiting from this conversation (3.9), as cards at the calls that asked.
		if (Array.isArray(message.needs)) {
			const next = new Map();
			for (const need of P.readNeeds(message.needs)) {
				const previous = needs.get(need.id);
				if (previous && JSON.stringify(previous) === JSON.stringify(need)) next.set(need.id, previous);
				else {
					stamp(need);
					knownNeeds.set(need.id, need);
				}
				next.set(need.id, need);
			}
			needs = next;
		}
		// A refusal the engine gave to an Undo or an answer, in its own words, under the line or card that asked.
		if (isObject(message.changeProblem) && Number.isInteger(message.changeProblem.change)) {
			refusals.set(message.changeProblem.change, stamp({ text: str(message.changeProblem.text) }));
			undoing.delete(message.changeProblem.change);
		}
		if (isObject(message.needProblem) && typeof message.needProblem.need === "string") {
			refusals.set(message.needProblem.need, stamp({ text: str(message.needProblem.text) }));
			answering.delete(message.needProblem.need);
		}
		if (isObject(message.names)) {
			const n = message.names;
			names = {
				conversationId: Number.isInteger(n.conversationId) ? n.conversationId : 0,
				agentName: str(n.agentName),
				mcp: isObject(n.mcp) ? n.mcp : {},
				agents: Array.isArray(n.agents) ? n.agents.filter(isObject) : [],
				apps: isObject(n.apps) ? n.apps : {},
				folder: n.folder === true,
				// A project's side chat (#1271): Send to the Orchestrator on its messages while its pane shows it, and no Fork.
				sideChat: isObject(n.sideChat)
					? { canSend: n.sideChat.canSend === true, sent: new Set(Array.isArray(n.sideChat.sent) ? n.sideChat.sent.filter(Number.isInteger) : []) }
					: null,
			};
			namesRevision = ++revision;
		}
		if (isObject(message.chat)) {
			chat = Ch.read(message.chat);
			chatRevision = ++revision;
			if (!chat.enabled) editing = menuFor = null;
		}
		if (isObject(message.palette)) applyPalette(message.palette);
		if (isObject(message.image)) (isObject(message.image.presented) ? receivePresentedPicture : receivePicture)(message.image);
		if (typeof message.notice === "string") showNotice(message.notice);
		// The full screen open on a phone follows a version drawn, added or answered, and the Mac's reach.
		if (gallery && (isObject(message.presented) || typeof message.macReachable === "boolean" || typeof message.livePages === "boolean")) showGallery();

		if (follow) pinned = true;
		schedule();
	}

	Object.defineProperty(window, "pi2", { value: Object.freeze({ receive }), writable: false, configurable: false });

	// MARK: - Palette

	const PALETTE = ["window", "panel", "card", "card2", "line", "line2", "tx", "tx2", "tx3", "acc", "ok", "warn", "bad", "on-acc"];
	const COLOUR = /^rgba?\(\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?\s*,\s*\d{1,3}(?:\.\d+)?\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/;

	function applyPalette(palette) {
		const root = document.documentElement;
		for (const name of PALETTE) {
			const value = palette[name];
			if (typeof value === "string" && COLOUR.test(value)) root.style.setProperty("--" + name, value);
		}
		if (palette.appearance === "dark" || palette.appearance === "light") {
			root.setAttribute("data-appearance", palette.appearance);
			root.style.setProperty("color-scheme", palette.appearance);
		}
	}

	// MARK: - Elements

	function el(tag, className, text) {
		const element = document.createElement(tag);
		if (className) element.className = className;
		if (text !== undefined && text !== null && text !== "") element.textContent = text;
		return element;
	}

	function button(className, label, text) {
		const b = el("button", className, text);
		b.type = "button";
		if (label) b.setAttribute("aria-label", label);
		b.setAttribute("data-nocopy", "");
		return b;
	}

	const GLYPHS = {
		terminal: ["M2.5 3h11a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M4.5 6.2 6.6 8l-2.1 1.8", "M8.2 10.2h3.3"],
		file: ["M4 1.5h5.2l3.3 3.3v9.2a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V2a.5.5 0 0 1 .5-.5z", "M9 1.7v3.3h3.3"],
		pencil: ["M10.6 2.4l3 3L6 13H3v-3z", "M9 4l3 3"],
		book: ["M2 3.2h4.2A1.8 1.8 0 0 1 8 5v8.6a1.4 1.4 0 0 0-1.4-1.4H2z", "M14 3.2H9.8A1.8 1.8 0 0 0 8 5v8.6a1.4 1.4 0 0 1 1.4-1.4H14z"],
		question: ["M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z", "M6.1 6.3a2 2 0 0 1 3.9.5c0 1.3-2 1.6-2 2.8", "M8 11.3v.2"],
		code: ["M5.5 4.5 2 8l3.5 3.5", "M10.5 4.5 14 8l-3.5 3.5"],
		cursor: ["M3.5 2.5 13 6.6 8.7 8.2l-1.6 4.4z"],
		globe: ["M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z", "M1.7 8h12.6", "M8 1.6c1.8 1.9 2.6 4 2.6 6.4S9.8 12.5 8 14.4C6.2 12.5 5.4 10.4 5.4 8S6.2 3.5 8 1.6z"],
		list: ["M6 4h8", "M6 8h8", "M6 12h8", "M2.3 4h.6", "M2.3 8h.6", "M2.3 12h.6"],
		memory: ["M4 1.8h8v12.4l-4-3-4 3z"],
		clock: ["M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13z", "M8 4.4V8l2.5 1.6"],
		folder: ["M1.5 4.2a1 1 0 0 1 1-1h3.6l1.6 1.6h5.8a1 1 0 0 1 1 1v6.4a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"],
		search: ["M7 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10z", "M10.6 10.6 14 14"],
		plug: ["M6 1.5v3", "M10 1.5v3", "M4 4.5h8v2.6a4 4 0 0 1-8 0z", "M8 11.1v3.4"],
		tool: ["M10.3 1.9a3.5 3.5 0 0 0-4.1 4.7L2.1 10.7a1.4 1.4 0 0 0 2 2l4.1-4.1a3.5 3.5 0 0 0 4.7-4.1l-2 2-1.8-.4-.4-1.8z"],
		sparkle: ["M8 1.6 9.3 6l4.4 1.4-4.4 1.4L8 13.2 6.7 8.8 2.3 7.4 6.7 6z"],
		chevron: ["M6 3.8 10.2 8 6 12.2"],
		copy: ["M5.5 5.5h7.2a.8.8 0 0 1 .8.8v7.2a.8.8 0 0 1-.8.8H5.5a.8.8 0 0 1-.8-.8V6.3a.8.8 0 0 1 .8-.8z", "M2.5 10.3V3.3a.8.8 0 0 1 .8-.8h7"],
		send: ["M14 2 7.2 8.8", "M14 2 9.6 14 7.2 8.8 2 6.4z"],
		fork: [
			"M5 4.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z", "M5 14.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z",
			"M11 4.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z", "M5 4.6v6.8", "M11 4.6v1a3 3 0 0 1-3 3H7a2 2 0 0 0-2 2",
		],
		check: ["M3 8.6l3 3 7-7.2"],
		retry: ["M13 8a5 5 0 1 1-1.5-3.6", "M13 2.2v2.6h-2.6"],
		caret: ["M4.5 6.5 8 10l3.5-3.5"],
		back: ["M10 3.8 5.8 8l4.2 4.2"],
		forward: ["M6 3.8 10.2 8 6 12.2"],
		open: ["M5.5 10.5l6-6", "M6.5 4.5h5v5"],
		beside: ["M2.5 3h11a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M8 3v10"],
		down: ["M8 3v10", "M4 9l4 4 4-4"],
		reply: ["M3 2.5v5a2 2 0 0 0 2 2h8.5", "M10.5 6.5l3 3-3 3"],
		close: ["M4 4l8 8", "M12 4l-8 8"],
		picture: ["M2.5 3h11a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M1.8 11l3.6-3.6 3 3 2-2 3.8 3.8", "M10.5 6.2v.1"],
		warning: ["M8 2 14.5 13.5h-13z", "M8 6.5v3", "M8 11.6v.1"],
		expand: ["M9.5 2.5h4v4", "M13.5 2.5 9 7", "M6.5 13.5h-4v-4", "M2.5 13.5 7 9"],
		page: ["M4 1.8h5.2l2.8 2.8v9.6H4z", "M9 1.8v3h3", "M6 8.5h4", "M6 10.8h4"],
	};

	function glyph(name, className = "glyph") {
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		svg.setAttribute("viewBox", "0 0 16 16");
		svg.setAttribute("class", className);
		svg.setAttribute("aria-hidden", "true");
		for (const d of GLYPHS[name] ?? GLYPHS.tool) {
			const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
			path.setAttribute("d", d);
			svg.appendChild(path);
		}
		return svg;
	}

	/**
	 * Starts an element's looping animation where a clock running since the page loaded has got to. Rows that stream
	 * are rebuilt many times a second, and an animation that began again with each rebuild would look frozen.
	 */
	function inPhase(element) {
		element.style.setProperty("--phase", -Math.round(performance.now()) + "ms");
		return element;
	}

	function spinner(label = "Running") {
		const s = el("span", "spinner");
		s.setAttribute("role", "img");
		s.setAttribute("aria-label", label);
		s.setAttribute("data-nocopy", "");
		return inPhase(s);
	}

	function labelPieces(pieces) {
		const label = el("span", "tool-label");
		for (const piece of pieces) {
			if (piece.style === "code") label.appendChild(el("code", "", piece.text));
			else if (piece.style) label.appendChild(el("span", piece.style, piece.text));
			else label.appendChild(document.createTextNode(piece.text));
		}
		return label;
	}

	function statsElement(stats) {
		const span = el("span", "stats");
		for (const part of stats.split(" ")) {
			if (span.firstChild) span.appendChild(document.createTextNode(" "));
			span.appendChild(el("span", part.startsWith("+") ? "add" : part.startsWith(char(0x2212)) ? "remove" : "", part));
		}
		return span;
	}

	// MARK: - Keyed children

	/**
	 * Brings `parent`'s children in line with `specs` ({key, sig, build(), update?(element)}): a child whose signature
	 * is unchanged is kept as it is, one that changed is updated in place or rebuilt, and children no longer listed go.
	 */
	function reconcile(parent, specs) {
		const known = parent.__rows ?? new Map();
		const next = new Map();
		let cursor = parent.firstChild;
		for (const spec of specs) {
			let entry = known.get(spec.key);
			if (!entry || entry.sig !== spec.sig) {
				if (entry && spec.update) {
					spec.update(entry.element);
					entry.sig = spec.sig;
				} else {
					const element = spec.build();
					if (spec.update) spec.update(element);
					if (entry) {
						if (cursor === entry.element) cursor = entry.element.nextSibling;
						entry.element.remove();
					}
					entry = { element, sig: spec.sig };
				}
			}
			next.set(spec.key, entry);
			if (entry.element !== cursor) parent.insertBefore(entry.element, cursor);
			else cursor = cursor.nextSibling;
		}
		for (const [key, entry] of known) if (!next.has(key) && entry.element.parentNode === parent) entry.element.remove();
		parent.__rows = next;
	}

	// MARK: - Rows

	const main = document.getElementById("transcript");

	function visibleItems() {
		const out = [];
		for (const id of order) {
			const item = items.get(id);
			if (item && item.kind !== "tool") out.push(item);
		}
		return out;
	}

	function render() {
		const visible = visibleItems();
		const specs = [];
		const shownCalls = new Set();
		// How the needs this conversation put were answered, from its items (#474): the wake markers carry it.
		answered = P.answersOf(Array.from(items.values()));
		// Failed attempts in a row show as one row, the last (a run waiting for a provider's limit can leave dozens).
		const failures = T.failedRuns(visible);
		// In a chat, the rows under which a control steps between versions.
		// A point older than the first entry the page has, while older ones are to come, waits for them (#440).
		const versionAt = chat.enabled ? Ch.versionRows(visible, chat.versions, olderToCome() ? order[0] ?? null : null) : new Map();
		// While older entries are on their way, a line at the top says so.
		if (earlier > 0 || loading || asked) specs.push({ key: "earlier", sig: "e", build: earlierRow });
		// The first answer of the turn each answer belongs to: entries put above can start a turn earlier (#380).
		let turnStart = null;
		visible.forEach((item, index) => {
			const next = visible[index + 1];
			if (item.kind === "assistant" && (index === 0 || visible[index - 1].kind !== "assistant")) turnStart = item.id;
			if (failures.hidden.has(item.id)) return;
			if (item.kind === "user") {
				const point = versionAt.get(item.id) ?? null;
				const own = chat.enabled ? [chatRevision, live.busy ? 1 : 0, editing && editing.id === item.id ? 1 : 0, pointKey(point)].join("/") : "";
				specs.push({ key: "i" + item.id, sig: "u" + rev(item) + "/" + own + "/" + sideKey(item.id), build: () => userRow(item, point) });
			} else if (item.kind === "assistant") {
				for (const call of calls(item)) shownCalls.add(call.callId);
				// A turn ends at the person's next message, or when the run is over; its actions wait until then.
				const turnEnd = next ? next.kind !== "assistant" : !live.partial && !live.busy;
				specs.push(assistantSpec(item, turnEnd, visible, index, failures.shown.get(item.id) ?? 1, versionAt.get(item.id) ?? null, turnStart));
			} else if (item.kind === "setup") {
				const spec = setupSpec(item, visible);
				if (spec) specs.push(spec);
			} else if (isObject(item.details) && isObject(item.details.wake) && typeof item.details.wake.text === "string") {
				const call = { callId: "wake:" + item.id, name: "pi2_wake", arguments: { summary: str(item.text) } };
				const fixed = { status: "done", result: { text: item.details.wake.text }, command: T.markerCommand(item) };
				specs.push({ key: "i" + item.id, sig: "w" + rev(item), build: () => el("div", "tool wake"), update: (row) => fillTool(row, call, "", fixed) });
			} else if (T.compaction(item)) {
				specs.push({ key: "i" + item.id, sig: "s" + rev(item) + "/" + namesRevision, build: () => compactionRow(T.compaction(item, names.agentName)) });
			} else {
				specs.push({ key: "i" + item.id, sig: "m" + rev(item), build: () => markerRow(str(item.text), T.markerCommand(item)) });
			}
		});
		if (live.partial) {
			for (const call of live.partial.toolCalls) shownCalls.add(call.callId);
			specs.push({ key: "partial", sig: "p" + liveRevision + "/" + namesRevision, build: () => article("assistant streaming", names.agentName || "Answer"), update: fillPartial });
		}
		// Something waiting on the person for a call that is not in view (it should always be; this is a safety net).
		for (const pending of inbox.values()) {
			if (!shownCalls.has(pending.callId)) specs.push({ key: "q:" + pending.id, sig: "q" + rev(pending), build: () => questionCard(pending, null) });
		}
		if (!live.partial && live.busy && live.tools.size === 0 && !live.retrying) {
			specs.push({ key: "working", sig: "w", build: workingRow });
		}
		// Rows put above those on screen must not move them: note the first row in view and where it is, and scroll by
		// however far it moved. A reader at the bottom stays there anyway.
		const kept = above && !pinned && rendered ? H.anchor(entryRows(), rectOf) : null;
		above = false;
		reconcile(main, specs);
		const by = H.shift(kept, rectOf);
		// The page scrolls by whole pixels and rows are fractions of one high: what is left over goes in a sliver of space
		// at the top, so the row stays put to a fraction of a pixel, and no further off with every part (H.settle).
		if (by !== 0) {
			const step = H.settle(by, sliver);
			sliver = step.pad;
			document.body.style.paddingTop = sliver > 0 ? sliver + "px" : "";
			scroller.scrollTop = scroller.scrollTop + step.scroll;
		}
		observePictures(main);
		rendered = true;
		if (pinned) scrollToBottom();
		updateJump();
		settleTurn();
		askIfNearTop();
	}

	const rectOf = (row) => row.getBoundingClientRect();

	// MARK: Older entries (#440)

	/** Whether the conversation may have entries older than the page's first: on their way, or to ask for. */
	function olderToCome() {
		return earlier > 0 || more || loading || asked;
	}

	/**
	 * Asks the app for the part of entries before the first the page has, when there is one to ask for and nothing else
	 * is on its way: when the reader nears the top, or `now` for a turn's Copy that needs them. The app asks the engine.
	 */
	function askOlder(now = false) {
		if (!rendered || !H.wantsOlder({ more, loading, asked, earlier, scrollTop: scroller.scrollTop, height: window.innerHeight, now })) return;
		asked = true;
		above = true;
		post({ type: "older" });
		schedule();
	}

	function askIfNearTop() {
		askOlder(false);
	}

	/** Whether the turn that ends at `index` may start before the page's first entry, which older entries would show. */
	function turnCut(visible, index) {
		return H.turnCut(visible, index, olderToCome());
	}

	/**
	 * Runs `then` with the whole text of the turn the answer `id` ends, once the page has all of it: at once, or once
	 * the older entries that hold its start have come, asking for them as needed. A turn's Copy never copies part of it.
	 */
	function wholeTurn(id, then) {
		wanting = { id, then };
		settleTurn();
	}

	function settleTurn() {
		if (!wanting) return;
		const visible = visibleItems();
		const index = visible.findIndex((item) => item.id === wanting.id);
		// Gone with a list started over: nothing to copy.
		if (index === -1) {
			wanting = null;
			return;
		}
		if (turnCut(visible, index)) return askOlder(true);
		const { then } = wanting;
		wanting = null;
		then(turnText(visible, index));
	}

	/** The page's rows that show entries, down the page: not the line that says older ones are coming. */
	function entryRows() {
		return Array.prototype.filter.call(main.children, (row) => !row.classList.contains("earlier"));
	}

	function earlierRow() {
		const row = el("div", "earlier", H.LOADING);
		row.setAttribute("role", "status");
		row.setAttribute("data-nocopy", "");
		return row;
	}

	/** A version point as text, for the signature of the row it sits under. */
	function pointKey(point) {
		return point ? [point.after, point.index, point.count].join(":") : "";
	}

	let scheduled = false;
	function schedule() {
		if (scheduled) return;
		scheduled = true;
		const run = () => {
			if (!scheduled) return;
			scheduled = false;
			render();
		};
		requestAnimationFrame(run);
		// Animation frames pause while the window is hidden; the transcript still keeps up.
		setTimeout(run, 150);
	}

	function article(kind, label) {
		const row = el("article", "msg " + kind);
		row.setAttribute("aria-label", label);
		return row;
	}

	/** A line of its own across the transcript; one saying a background command ended has a way to its output. */
	function markerRow(text, command = "") {
		const row = el("div", "marker");
		// A separator's contents are not reachable, so a line with a button in it is a group instead.
		row.setAttribute("role", command ? "group" : "separator");
		row.setAttribute("aria-label", text);
		row.appendChild(el("span", "", text));
		if (command) row.appendChild(outputButton(command));
		return row;
	}

	/** The line for a summary of earlier messages, with the note on what to keep below it when there is one. */
	function compactionRow(summary) {
		if (!summary.note) return markerRow(summary.text);
		const row = el("div", "compaction");
		row.appendChild(markerRow(summary.text));
		const note = el("div", "compaction-note");
		note.appendChild(el("div", "compaction-note-label", summary.noteLabel));
		note.appendChild(el("p", "", summary.note));
		row.appendChild(note);
		return row;
	}

	/**
	 * Output, for a row about a background command: asks the app to open the window with what the command printed. The
	 * app checks the id is one this conversation's rows name; for one pi² no longer has, the window says so.
	 */
	function outputButton(command) {
		const what = `Show what ${command} printed, in a window of its own`;
		const b = button("link-button output-button", what, "Output");
		b.title = what;
		b.appendChild(glyph("open", "open-glyph"));
		b.addEventListener("click", (event) => {
			event.stopPropagation();
			post({ type: "output", id: command });
		});
		return b;
	}

	/**
	 * Open and Save a Copy for a document a call wrote (#286): in the app the person uses for that kind of file, or a copy
	 * where they choose. A chat's documents are kept in the data folder, where the person would not find them. The page
	 * names the call's entry only; the app finds the file from its result.
	 */
	function documentButtons(written) {
		const box = el("span", "chat-actions");
		const open = button("link-button", "Open " + written.name, "Open");
		open.title = "Open " + written.name;
		open.appendChild(glyph("open", "open-glyph"));
		open.addEventListener("click", (event) => {
			event.stopPropagation();
			post({ type: "openDocument", entry: written.entry });
		});
		const save = button("link-button", "Save a copy of " + written.name, "Save a Copy" + ELLIPSIS);
		save.title = "Save a copy of " + written.name + " where you choose";
		save.addEventListener("click", (event) => {
			event.stopPropagation();
			post({ type: "saveDocument", entry: written.entry });
		});
		box.append(open, save);
		return box;
	}

	function workingRow() {
		const row = inPhase(el("div", "working"));
		row.setAttribute("role", "status");
		row.setAttribute("aria-label", "Working");
		row.setAttribute("data-nocopy", "");
		for (let i = 0; i < 3; i++) row.appendChild(el("span"));
		return row;
	}

	/**
	 * The buttons under a message or a turn, shown while the pointer is over it. A control that steps between versions
	 * (`point`) stays in view: it says there are other versions, at the bar's outer end (its start under an answer, which
	 * lines up on the left, its end under a message of the person's). `after` comes last in the bar (the list of models).
	 */
	function actionsBar(actions, point = null, after = null, pointFirst = false) {
		const bar = el("div", "actions" + (point ? " has-versions" : ""));
		bar.setAttribute("role", "toolbar");
		bar.setAttribute("aria-label", "Message actions");
		bar.setAttribute("data-nocopy", "");
		if (point && pointFirst) bar.appendChild(versionStepper(point));
		for (const action of actions) {
			const b = button("action" + (action.narrow ? " narrow" : ""), action.label);
			b.title = action.label;
			b.appendChild(glyph(action.glyph, "action-glyph"));
			if (action.expanded !== undefined) {
				b.setAttribute("aria-haspopup", "menu");
				b.setAttribute("aria-expanded", String(action.expanded));
			}
			b.addEventListener("click", (event) => {
				event.stopPropagation();
				action.run(b);
			});
			bar.appendChild(b);
		}
		if (point && !pointFirst) bar.appendChild(versionStepper(point));
		if (after) bar.appendChild(after);
		return bar;
	}

	/** "‹ 2 / 3 ›": which version of a message or an answer is shown, and a way to the others. Not while an answer is being written. */
	function versionStepper(point) {
		const box = el("span", "versions");
		box.setAttribute("role", "group");
		box.setAttribute("aria-label", `Version ${point.index + 1} of ${point.count}`);
		const go = (index, label, glyphName) => {
			const b = button("action narrow", label);
			b.title = live.busy ? label + " (once the answer is finished)" : label;
			b.appendChild(glyph(glyphName, "action-glyph"));
			b.disabled = live.busy || index < 0 || index >= point.count;
			b.addEventListener("click", (event) => {
				event.stopPropagation();
				if (!b.disabled) post({ type: "version", after: point.after, index });
			});
			return b;
		};
		box.appendChild(go(point.index - 1, "Previous version", "back"));
		box.appendChild(el("span", "version-count", `${point.index + 1} / ${point.count}`));
		box.appendChild(go(point.index + 1, "Next version", "forward"));
		return box;
	}

	function flash(b, text) {
		b.classList.add("done");
		const previous = b.getAttribute("aria-label");
		b.setAttribute("aria-label", text);
		b.title = text;
		setTimeout(() => {
			b.classList.remove("done");
			b.setAttribute("aria-label", previous);
			b.title = previous;
		}, 1400);
	}

	/** Send to the Orchestrator on a side chat's message or answer (#1271): the app works out what is sent. */
	function sendAction(entry) {
		return { label: "Send to the Orchestrator", glyph: "send", run: (b) => {
			post({ type: "sendToOrchestrator", entry });
			flash(b, "Sending to the orchestrator");
		} };
	}

	/** Under a side chat's message sent on, while its pane is open. */
	function sentNote() {
		const note = noteRow("muted sent", "Sent to the orchestrator", "check");
		note.setAttribute("data-nocopy", "");
		return note;
	}

	/** What a row of a side chat shows of Send to the Orchestrator, for its signature. */
	function sideKey(id) {
		if (!names.sideChat) return "";
		return (names.sideChat.canSend ? "c" : "") + (names.sideChat.sent.has(id) ? "s" : "");
	}

	function copyAction(text) {
		return { label: "Copy", glyph: "copy", run: (b) => {
			post({ type: "copy", text: text() });
			flash(b, "Copied");
		} };
	}

	// MARK: The person's messages

	function userRow(item, point) {
		const row = article("user", "You");
		const notes = Array.isArray(item.attachments) ? item.attachments.filter(isObject) : [];
		const count = Number.isInteger(item.images) && item.images > 0 ? Math.min(item.images, 50) : 0;
		const pictureNames = notes.filter((note) => note.kind === "image").map((note) => str(note.name));
		const files = notes.filter((note) => note.kind !== "image");
		if (count > 0 || files.length > 0) {
			const strip = el("div", "attachments");
			for (let index = 0; index < count; index++) {
				const name = pictureNames[index] || `Picture ${index + 1}`;
				strip.appendChild(thumbnail(item.id, index, name, "Picture you attached: " + name));
			}
			for (const file of files) {
				const chip = el("div", "chip");
				chip.setAttribute("data-copy", `[File: ${str(file.name)}]`);
				chip.title = str(file.name);
				chip.appendChild(glyph("file", "chip-glyph"));
				const words = el("span", "chip-words");
				words.appendChild(el("span", "chip-name", str(file.name)));
				words.appendChild(el("span", "chip-size", T.formatBytes(file.size)));
				chip.appendChild(words);
				chip.setAttribute("role", "img");
				chip.setAttribute("aria-label", `Attached file ${str(file.name)}, ${T.formatBytes(file.size)}`);
				strip.appendChild(chip);
			}
			row.appendChild(strip);
		}
		if (editing && editing.id === item.id) {
			row.appendChild(editor(item));
			return row;
		}
		if (str(item.text) !== "") row.appendChild(el("div", "bubble", item.text));
		const actions = [copyAction(() => str(item.text))];
		if (names.sideChat && names.sideChat.canSend && str(item.text).trim() !== "") {
			row.setAttribute("data-send", String(item.id));
			actions.push(sendAction(item.id));
		}
		if (names.sideChat && names.sideChat.sent.has(item.id)) row.appendChild(sentNote());
		// Edit sends the message again in its place, as a new version; the earlier one stays, a step away.
		if (chat.enabled) {
			actions.push({ label: "Edit", glyph: "pencil", run: () => {
				editing = { id: item.id, text: str(item.text) };
				menuFor = null;
				schedule();
			} });
		}
		row.appendChild(actionsBar(actions, point));
		return row;
	}

	/** The person's message, open for editing: Return sends it as a new version, Escape or Cancel leaves it as it was. */
	function editor(item) {
		const box = el("div", "editor");
		box.setAttribute("data-nocopy", "");
		const field = el("textarea", "answer-field edit-field");
		field.rows = 1;
		field.value = editing.text;
		field.setAttribute("aria-label", "Your message, edited");
		const buttons = el("div", "editor-buttons");
		const cancel = button("btn", null, "Cancel");
		const send = button("btn primary", null, "Send");
		const hasFiles = (Array.isArray(item.attachments) && item.attachments.length > 0) || (Number.isInteger(item.images) && item.images > 0);
		const ready = () => (send.disabled = field.value.trim() === "" && !hasFiles);
		ready();
		const close = () => {
			editing = null;
			schedule();
		};
		const submit = () => {
			if (send.disabled) return;
			post({ type: "edit", entry: item.id, text: field.value });
			pinned = true;
			close();
		};
		const fit = () => {
			field.style.height = "auto";
			field.style.height = field.scrollHeight + 2 + "px";
		};
		field.addEventListener("input", () => {
			if (editing) editing.text = field.value;
			ready();
			fit();
		});
		field.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				close();
				return;
			}
			// Return sends; Shift-Return or Option-Return starts a new line, as in the app's message field.
			const action = K.returnKey(event);
			if (action === "send") {
				event.preventDefault();
				submit();
			} else if (action === "newLine") {
				event.preventDefault();
				if (!document.execCommand("insertText", false, "\n")) {
					field.setRangeText("\n", field.selectionStart, field.selectionEnd, "end");
					field.dispatchEvent(new Event("input"));
				}
			} else if (action === "nothing") {
				event.preventDefault();
			}
		});
		cancel.addEventListener("click", close);
		send.addEventListener("click", submit);
		buttons.append(cancel, send);
		box.append(field, buttons);
		const note = el("p", "editor-note", "Sent as a new version. The one before stays, a step away.");
		box.appendChild(note);
		setTimeout(() => {
			if (!field.isConnected) return;
			fit();
			field.focus();
			field.setSelectionRange(field.value.length, field.value.length);
		}, 0);
		return box;
	}

	// MARK: Answers

	const phaseOf = (item) => (item.stop === "aborted" || item.stop === "error" ? "stopped" : "live");
	/** How the engine words the result of a call the person declined (DECLINED in engine/src/extensions.ts). */
	const DECLINED = /The person declined this action\b/;

	const calls = (item) => (Array.isArray(item.toolCalls) ? item.toolCalls.filter((call) => isObject(call) && typeof call.callId === "string") : []);

	/**
	 * Where a call stands. `phase` is "preparing" for a call the model is still writing, "stopped" for one in an
	 * answer that was interrupted (it never ran), and "live" otherwise.
	 */
	function statusOf(call, phase) {
		if (phase === "preparing") return "preparing";
		const result = results.get(call.callId);
		// A call the person declined never ran: it is not a failure of the tool, and must not read as one.
		if (result) return result.isError ? (DECLINED.test(str(result.text)) ? "denied" : "failed") : "done";
		return live.busy && phase !== "stopped" ? "running" : "none";
	}

	function callSignature(call, phase) {
		const pending = inbox.get(call.callId);
		return [
			call.callId,
			statusOf(call, phase),
			rev(results.get(call.callId)),
			rev(live.tools.get(call.callId)),
			pending ? rev(pending) : 0,
			phase === "preparing" ? JSON.stringify(call.arguments ?? null) : "",
			presentKey(call),
		].join(":");
	}

	/** What a `present` call's card was drawn from: its record, the item shown on a phone, and an answer on its way. */
	function presentKey(call) {
		if (call.name !== "present") return "";
		let record = null;
		for (const candidate of presented.values()) if (candidate.versions.some((version) => version.callId === call.callId)) record = candidate;
		const view = presentedView(call);
		const waiting = view && view.question && presentAnswering.has(view.question.need) ? 1 : 0;
		return [rev(record), presentShown.get(call.callId) ?? 0, waiting, outOfReach ? 1 : 0, livePages ? 1 : 0].join(",");
	}

	/** The version a `present` call's card shows, or null for the plain row (none yet, or none this page understands). */
	function presentedView(call) {
		const result = results.get(call.callId);
		return Pr.forCall(presented, call.callId, result && !result.isError ? result.details : null);
	}

	function assistantSpec(item, turnEnd, visible, index, attempts, point, turnStart) {
		const phase = phaseOf(item);
		// A chat's controls at the end of a turn change with the chat, its sources with the results of the turn's calls.
		const own = chat.enabled && turnEnd ? [chatRevision, menuFor === item.id ? 1 : 0, live.busy ? 1 : 0, pointKey(point), ...turnOf(visible, index).map((answer) => calls(answer).map((call) => rev(results.get(call.callId))).join(","))].join("/") : "";
		// The end of a turn copies the whole turn, which starts earlier once entries come above it.
		const cut = turnEnd && turnCut(visible, index) ? 1 : 0;
		const sig = ["a", rev(item), turnEnd ? 1 : 0, turnEnd ? turnStart : "", cut, namesRevision, attempts, own, ...calls(item).map((call) => callSignature(call, phase)), ...calls(item).map(projectKey)].join("|");
		return {
			key: "i" + item.id,
			sig,
			build: () => article("assistant", names.agentName || "Answer"),
			update: (row) => fillAnswer(row, item, turnEnd, visible, index, attempts, point),
		};
	}

	/** The answers of the turn that ends at `index`: it and the answers just before it. */
	function turnOf(visible, index) {
		const turn = [];
		for (let i = index; i >= 0 && visible[i].kind === "assistant"; i--) turn.unshift(visible[i]);
		return turn;
	}

	/** The text of the whole turn an answer ends: its own and that of the answers just before it. */
	function turnText(visible, index) {
		const parts = [];
		for (let i = index; i >= 0 && visible[i].kind === "assistant"; i--) {
			if (str(visible[i].text).trim() !== "") parts.unshift(visible[i].text);
		}
		return parts.join("\n\n");
	}

	function fillAnswer(row, item, turnEnd, visible, index, attempts, point) {
		const stop = str(item.stop);
		const interrupted = stop === "aborted" || stop === "error";
		const text = str(item.text);
		const thinking = str(item.thinking);
		const itemCalls = calls(item);
		const parts = [];
		if (interrupted) {
			const failed = attempts > 1 ? `${attempts} attempts in a row failed; the last said:` : "This attempt failed";
			const note = stop === "error" ? failed : `Interrupted ${char(0x2014)} kept in the transcript`;
			parts.push({ key: "stop", sig: stop + attempts, build: () => noteRow("warn", note, "warning") });
		}
		if (thinking.trim() !== "") parts.push(thinkingSpec("th:" + item.id, thinking, false, rev(item)));
		if (text !== "") {
			parts.push({
				key: "text",
				sig: "t" + rev(item) + markdownTag(),
				build: () => el("div", "md" + (interrupted ? " dim" : "")),
				update: (box) => MD.patch(document, box, text, markdownOptions()),
			});
		}
		if (str(item.error) !== "") parts.push({ key: "error", sig: item.error, build: () => el("div", "error-text", item.error) });
		if (itemCalls.length > 0) {
			parts.push({
				key: "tools",
				sig: "c" + itemCalls.map((call) => callSignature(call, phaseOf(item))).join("|") + "/" + namesRevision + "/" + itemCalls.map(projectKey).join("|"),
				build: () => el("div", "tools"),
				update: (box) => reconcile(box, callSpecs(itemCalls, phaseOf(item))),
			});
		}
		if (stop === "length") parts.push({ key: "length", sig: "l", build: () => noteRow("muted", "The answer was cut off at the model" + RSQUO + "s output limit.") });
		if (turnEnd && names.sideChat && names.sideChat.sent.has(item.id)) parts.push({ key: "sent", sig: "s", build: sentNote });
		// The pages a chat's answer read, named under it as links.
		const read = chat.enabled && turnEnd ? Ch.sources(turnOf(visible, index), results, MD.safeURL) : [];
		if (read.length > 0) parts.push({ key: "sources", sig: "s" + read.map((source) => source.url + "\n" + source.title).join("\n"), build: () => sourcesList(read) });
		if (turnEnd) {
			const own = chat.enabled ? [chatRevision, menuFor === item.id ? 1 : 0, live.busy ? 1 : 0, pointKey(point)].join("/") : "";
			// Copy takes the whole turn, which starts earlier once older entries come above it.
			const first = turnOf(visible, index)[0];
			// A turn whose start the page does not have yet gets it before it is copied or saved (#440).
			const cut = turnCut(visible, index);
			parts.push({
				key: "actions",
				sig: "x" + rev(item) + "/" + own + "/" + (first ? first.id : "") + "/" + (cut ? 1 : 0),
				build: () => {
					const actions = [];
					const words = turnText(visible, index);
					if (words !== "" || cut) {
						actions.push({ label: "Copy", glyph: "copy", run: (b) => {
							if (!cut) {
								post({ type: "copy", text: words });
								return flash(b, "Copied");
							}
							flash(b, H.LOADING);
							wholeTurn(item.id, (whole) => {
								if (whole !== "") post({ type: "copy", text: whole });
							});
						} });
					}
					// A long answer can be kept as a file, as a code block can (#286): its Markdown, as written.
					if (T.longAnswer(words)) {
						const save = (text) => post({ type: "save", text, name: T.saveName("answer") });
						actions.push({ label: "Save as a File" + ELLIPSIS, glyph: "down", run: () => (cut ? wholeTurn(item.id, save) : save(words)) });
					}
					// A side chat is not forked; its answers go on to the orchestrator instead (#1271).
					if (names.sideChat) {
						if (names.sideChat.canSend && words !== "") actions.push(sendAction(item.id));
						return actionsBar(actions);
					}
					if (!chat.enabled) {
						actions.push({ label: "Fork from here", glyph: "fork", run: () => post({ type: "fork", entry: item.id }) });
						return actionsBar(actions);
					}
					// Try Again answers the turn's message again, as a new version; the list beside it does so with another model.
					actions.push({ label: "Try Again", glyph: "retry", run: () => post({ type: "retry", entry: item.id }) });
					if (chat.models.length > 0) {
						actions.push({ label: "Try Again with Another Model", glyph: "caret", narrow: true, expanded: menuFor === item.id, run: () => {
							menuFor = menuFor === item.id ? null : item.id;
							schedule();
						} });
					}
					return actionsBar(actions, point, menuFor === item.id ? modelMenu(item) : null, true);
				},
			});
		}
		reconcile(row, parts);
		// A right-click on any answer of a side chat offers to send its turn on (#1271).
		if (names.sideChat && names.sideChat.canSend) row.setAttribute("data-send", String(item.id));
		else row.removeAttribute("data-send");
		row.classList.toggle("has-text", text !== "" || thinking !== "");
		row.classList.toggle("starts-with-tools", text === "" && thinking === "" && !interrupted && itemCalls.length > 0);
		row.classList.toggle("ends-with-tools", itemCalls.length > 0 && stop !== "length" && str(item.error) === "");
		row.classList.toggle("turn-end", turnEnd);
	}

	/** "Sources" and a link to each page the answer read; a click opens it in the person's browser, as any link here. */
	function sourcesList(read) {
		const box = el("div", "sources");
		box.setAttribute("role", "group");
		box.setAttribute("aria-label", "Sources");
		box.appendChild(el("span", "sources-label", "Sources"));
		const list = el("ol", "sources-list");
		for (const source of read) {
			const li = el("li");
			const link = el("a", "source");
			link.setAttribute("href", source.url);
			link.title = source.url;
			link.appendChild(glyph("globe", "source-glyph"));
			link.appendChild(el("span", "source-title", Ch.sourceLabel(source)));
			li.appendChild(link);
			list.appendChild(li);
		}
		box.appendChild(list);
		return box;
	}

	/** The models Try Again can use, as the model selector lists them, with the one in use ticked. */
	function modelMenu(item) {
		const menu = el("div", "model-menu");
		menu.setAttribute("role", "menu");
		menu.setAttribute("aria-label", "Try again with");
		menu.appendChild(el("div", "model-menu-title", "Try again with"));
		for (const group of Ch.modelGroups(chat.models)) {
			const section = el("div", "model-group");
			section.setAttribute("role", "group");
			section.setAttribute("aria-label", group.name);
			section.appendChild(el("div", "model-group-name", group.name));
			for (const model of group.models) {
				const current = chat.model === model.provider + "/" + model.id;
				const choice = button("model-choice" + (current ? " current" : ""), null);
				choice.setAttribute("role", "menuitem");
				if (current) choice.appendChild(glyph("check", "model-check"));
				choice.appendChild(el("span", "", model.name));
				choice.addEventListener("click", (event) => {
					event.stopPropagation();
					menuFor = null;
					post({ type: "retry", entry: item.id, model: { provider: model.provider, modelId: model.id } });
					schedule();
				});
				section.appendChild(choice);
			}
			menu.appendChild(section);
		}
		setTimeout(() => menu.isConnected && menu.querySelector(".model-choice")?.focus(), 0);
		return menu;
	}

	// The list of models closes on a click elsewhere, or Escape.
	const closeMenu = () => {
		if (menuFor === null) return;
		menuFor = null;
		schedule();
	};
	document.addEventListener("click", (event) => {
		if (!(event.target instanceof Element && event.target.closest(".model-menu"))) closeMenu();
	});
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeMenu();
	});

	/**
	 * How the conversation's own Markdown is drawn: a relative link names a file only when the conversation has a folder
	 * to find it in (#451). A hand-off's answer leaves these out, as its sub-chat may work in another folder.
	 */
	const markdownOptions = () => ({ folder: names.folder });
	const markdownTag = () => (names.folder ? "/f" : "");

	function noteRow(tone, text, glyphName) {
		const note = el("div", "note " + tone);
		if (glyphName) note.appendChild(glyph(glyphName));
		note.appendChild(document.createTextNode(text));
		return note;
	}

	/** The answer still arriving: its thinking, its text with a dot at the end, and the calls it is writing. */
	function fillPartial(row) {
		const partial = live.partial;
		if (!partial) return;
		const parts = [];
		const streamingThought = partial.text === "" && partial.toolCalls.length === 0;
		if (partial.thinking.trim() !== "") parts.push(thinkingSpec("th:partial", partial.thinking, streamingThought, liveRevision));
		if (partial.text !== "") {
			parts.push({
				key: "text",
				sig: "t" + liveRevision + markdownTag(),
				build: () => el("div", "md"),
				update: (box) => {
					const caret = box.querySelector(".caret");
					if (caret) caret.remove();
					MD.patch(document, box, partial.text, markdownOptions());
					if (partial.toolCalls.length === 0) placeCaret(box);
				},
			});
		}
		if (partial.toolCalls.length > 0) {
			parts.push({
				key: "tools",
				sig: "c" + liveRevision + "/" + namesRevision,
				build: () => el("div", "tools"),
				update: (box) => reconcile(box, partial.toolCalls.map((call) => toolSpec(call, "preparing"))),
			});
		}
		if (partial.text === "" && partial.thinking.trim() === "" && partial.toolCalls.length === 0) {
			parts.push({ key: "working", sig: "w", build: workingRow });
		}
		reconcile(row, parts);
		// Spaced as the answer will be once it is committed, so nothing shifts when it is.
		row.classList.toggle("starts-with-tools", partial.text === "" && partial.thinking.trim() === "" && partial.toolCalls.length > 0);
	}

	/** The pulsing dot that marks where streaming text has got to, at the end of its last line. */
	function placeCaret(box) {
		const caret = inPhase(el("span", "caret"));
		caret.setAttribute("aria-hidden", "true");
		caret.setAttribute("data-nocopy", "");
		let target = box.lastElementChild;
		while (target) {
			if (target.classList.contains("codeblock")) {
				target = target.querySelector("pre code");
				break;
			}
			const tag = target.localName;
			if (tag === "hr") {
				target = null;
				break;
			}
			if (["p", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th"].includes(tag) || target.classList.contains("li-text")) break;
			const last = target.lastElementChild;
			if (!last) break;
			target = last;
		}
		(target ?? box).appendChild(caret);
	}

	// MARK: Thinking

	function thinkingSpec(key, text, streaming, version) {
		return {
			key: "thinking",
			sig: key + "/" + version + "/" + (streaming ? 1 : 0) + markdownTag(),
			build: () => {
				const row = el("div", "thinking");
				const head = el("div", "row-head thinking-head");
				row.appendChild(head);
				const body = el("div", "row-body thinking-body md");
				body.id = "body-" + key.replace(/[^\w-]/g, "_");
				row.appendChild(body);
				return row;
			},
			update: (row) => {
				const head = row.firstChild;
				const body = row.lastChild;
				// The line itself changes only when thinking stops; more thought arriving only changes what it opens to.
				if (row.__streaming !== streaming) {
					row.__streaming = streaming;
					head.replaceChildren();
					head.appendChild(streaming ? spinner("Thinking") : glyph("sparkle"));
					head.appendChild(el("span", "tool-label" + (streaming ? " shimmer" : ""), streaming ? "Thinking" + ELLIPSIS : "Thought"));
					head.appendChild(chevron(body.id, streaming ? "Thinking" : "Thought"));
					if (streaming) inPhase(head.children[1]);
				}
				const toggle = head.lastChild;
				const open = opened.get(key) ?? false;
				const apply = (value) => {
					row.classList.toggle("open", value);
					body.hidden = !value;
					toggle.setAttribute("aria-expanded", String(value));
					if (value) MD.patch(document, body, text, markdownOptions());
				};
				apply(open);
				head.onclick = (event) => {
					if (selectionInside(head) || event.target.closest("a")) return;
					userToggle(row, () => {
						const value = !(opened.get(key) ?? false);
						opened.set(key, value);
						apply(value);
					});
				};
			},
		};
	}

	function chevron(controls, what) {
		const b = button("chevron", "Show details: " + what);
		b.setAttribute("aria-controls", controls);
		b.appendChild(glyph("chevron", "chevron-glyph"));
		return b;
	}

	/** Whether the person has just selected text in `element`, so a click there ended a drag rather than asked to open. */
	function selectionInside(element) {
		const selection = window.getSelection();
		return !!selection && !selection.isCollapsed && selection.rangeCount > 0 && element.contains(selection.getRangeAt(0).commonAncestorContainer);
	}

	// MARK: Tool rows

	let bodyCount = 0;

	function toolSpec(call, phase) {
		const pending = phase === "preparing" ? null : inbox.get(call.callId);
		// A presentation is a card in place of its row, with the row folded under it; its question is the card's own.
		const shown = call.name === "present" && phase !== "preparing" ? presentedView(call) : null;
		if (shown) {
			return { key: "pr:" + call.callId, sig: callSignature(call, phase) + "/" + namesRevision, build: () => el("div", "present-call"), update: (row) => fillPresent(row, call, phase) };
		}
		if (pending) return { key: "q:" + pending.id, sig: "q" + rev(pending) + "/" + namesRevision, build: () => questionCard(pending, call) };
		const sig = callSignature(call, phase) + "/" + namesRevision;
		if (call.name === "delegate") return { key: "d:" + call.callId, sig, build: () => el("div", "tool delegate"), update: (row) => fillDelegate(row, call, phase) };
		return { key: "t:" + call.callId, sig, build: () => el("div", "tool"), update: (row) => fillTool(row, call, phase) };
	}

	// MARK: A project's changes and needs (#474)

	/** The change the person's allowing the need `id` made, where it made one: a change with no call of its own. */
	function allowedChangeOf(need) {
		return P.allowedChange(changes, need);
	}

	/**
	 * How the change line and the need card a call's row carries read now, for the signature of the part that holds them,
	 * and of the answer whose row holds the part. It has to include both: a card answered on the board, or a change
	 * undone elsewhere, changes nothing about the entry, so only its own signature can bring the new state to the page.
	 */
	function projectKey(call) {
		return P.callKey(call, { results, changes, needs, knownNeeds, answered, refusals, undoing, answering, rev });
	}

	/** A call's row, then the line for the change it made and the card for what it asked, where it made them (3.12, 7.2). */
	function callSpecs(itemCalls, phase) {
		const specs = [];
		for (const call of itemCalls) {
			specs.push(toolSpec(call, phase));
			const result = results.get(call.callId);
			const change = P.namedOf(result, "change");
			if (change !== null && changes.has(change)) specs.push(changeSpec(change));
			const need = P.namedOf(result, "need");
			if (need !== null) {
				// A question or a decision has no card here (7.2), so it gets no line saying it no longer waits either.
				const card = P.showNeed({ needs, knownNeeds, answered }, need) ? needSpec(need) : null;
				if (card !== null) specs.push(card);
				// What allowing the request made, when it made something, has no call of its own: its line rides here.
				const allowed = allowedChangeOf(need);
				if (allowed !== null) specs.push(changeSpec(allowed.id));
			}
		}
		return specs;
	}

	/** The line for one change (3.12): what changed, in the record's own words, with Undo while it can be. */
	function changeSpec(id) {
		const change = changes.get(id);
		return {
			key: "x:" + id,
			sig: [rev(change), rev(refusals.get(id)) || 0, undoing.has(id) ? 1 : 0].join("/"),
			build: () => el("div", "change-line" + (change.undone ? " undone" : "")),
			update: (row) => fillChangeLine(row, change),
		};
	}

	function fillChangeLine(row, change) {
		const words = P.changeWords(change, Date.now());
		const problem = refusals.get(change.id);
		row.className = "change-line" + (change.undone ? " undone" : "");
		row.setAttribute("role", change.canUndo ? "group" : "separator");
		row.setAttribute("aria-label", words.summary + (words.note !== "" ? " " + words.note : ""));
		row.replaceChildren();
		row.appendChild(el("span", "change-summary", words.summary));
		if (words.note !== "") row.appendChild(el("span", "change-note", words.note));
		if (change.canUndo) row.appendChild(undoButton(change));
		if (problem) row.appendChild(el("span", "change-problem", str(problem.text)));
	}

	/** Undo, at the end of a change's line: what it changed goes back as it was. */
	function undoButton(change) {
		const b = button("link-button undo-button", "Undo this change", "Undo");
		b.title = "Undo this change; what it changed goes back as it was";
		b.disabled = undoing.has(change.id);
		b.addEventListener("click", (event) => {
			event.stopPropagation();
			if (undoing.has(change.id)) return;
			undoing.add(change.id);
			post({ type: "undo", change: change.id });
			schedule();
		});
		return b;
	}

	/** The card for what a call asked for (7.2) while it waits, then the line with its outcome once answered. */
	function needSpec(id) {
		const open = needs.get(id);
		const known = open ?? knownNeeds.get(id);
		const outcome = answered.get(id);
		const sig = [rev(open) || 0, rev(known) || 0, outcome ? outcome.ended + "/" + outcome.label : "", rev(refusals.get(id)) || 0, answering.has(id) ? 1 : 0].join("/");
		if (open !== undefined) {
			return { key: "n:" + id, sig, build: () => el("div", "card need " + open.kind), update: (row) => fillNeedCard(row, open) };
		}
		return {
			key: "n:" + id,
			sig,
			build: () => el("div", "change-line need-outcome"),
			update: (row) => {
				const text = P.outcomeWords(known, outcome);
				// The card that asked was an element with a card's frame: the line it becomes is the page's quiet one.
				row.className = "change-line need-outcome";
				row.setAttribute("role", "separator");
				row.setAttribute("aria-label", text);
				row.replaceChildren(el("span", "change-summary", text));
			},
		};
	}

	function fillNeedCard(row, need) {
		const words = P.cardWords(need);
		const problem = refusals.get(need.id);
		row.className = "card need " + need.kind;
		row.setAttribute("role", "group");
		row.setAttribute("aria-label", words.title);
		row.replaceChildren();
		// Who asks, what would be allowed or added, and why: each line built by the module that words it, as text.
		for (const node of P.needRows(document, need)) row.appendChild(node);
		const choices = el("div", "card-buttons");
		choices.setAttribute("data-nocopy", "");
		const rule = need.kind === "rule";
		const decide = (answer) => {
			for (const b of choices.querySelectorAll("button")) b.disabled = true;
			answering.add(need.id);
			post({ type: "answerNeed", need: need.id, answer });
			schedule();
		};
		// The words the contract and the board's cards give each kind: Allow and Refuse for reach, Accept and Refuse for a rule.
		const allow = button("btn primary", null, words.accept);
		allow.title = rule ? "Add this rule to the project, as it stands" : "Let the agent have what it asks for";
		allow.addEventListener("click", (event) => {
			event.stopPropagation();
			decide(rule ? { kind: "rule", accept: true } : { kind: "reach", allow: true });
		});
		const refuse = button("btn danger", null, words.refuse);
		refuse.title = rule ? "Refuse the proposed rule; nothing changes" : "Refuse what it asks for; nothing changes";
		refuse.addEventListener("click", (event) => {
			event.stopPropagation();
			decide(rule ? { kind: "rule", accept: false } : { kind: "reach", allow: false });
		});
		allow.disabled = refuse.disabled = answering.has(need.id);
		choices.append(allow, refuse);
		row.appendChild(choices);
		if (problem) {
			const text = el("p", "card-problem", str(problem.text));
			text.setAttribute("data-nocopy", "");
			row.appendChild(text);
		}
	}

	/**
	 * The agent's set-up command in a new worktree, drawn as a command row. The engine writes one entry as it starts and
	 * one as it ends; the start shows, with a spinner and what it has printed so far (sent with the live state), only
	 * until its end arrives. Both are one call, by run, so a row the person opened stays open when it ends.
	 */
	function setupSpec(item, visible) {
		const details = isObject(item.details) ? item.details : {};
		const running = details.status === "running";
		const ended = (other) => other.kind === "setup" && isObject(other.details) && other.details.run === details.run && other.details.status !== "running";
		if (running && visible.some(ended)) return null;
		const call = { callId: "setup:" + (str(details.run) || item.id), name: "pi2_setup", arguments: { command: str(details.command) } };
		const output = running && live.setup && live.setup.run === details.run ? live.setup : null;
		const fixed = running
			? { status: "running", result: undefined, live: output ? { callId: call.callId, name: call.name, status: "running", output: output.output } : undefined }
			: { status: details.status === "failed" ? "failed" : "done", result: { id: item.id, text: str(details.output), isError: details.status === "failed", details } };
		return { key: "s" + item.id, sig: "s" + rev(item) + "/" + fixed.status + "/" + rev(output), build: () => el("div", "tool"), update: (row) => fillTool(row, call, "", fixed) };
	}

	function appendToolNote(head, pieces) {
		if (pieces.length === 0) return;
		const note = labelPieces(pieces);
		note.className = "tool-label tool-note";
		note.setAttribute("data-nocopy", "");
		head.appendChild(note);
	}

	function fillTool(row, call, phase, fixed) {
		const key = "t:" + call.callId;
		const status = fixed ? fixed.status : statusOf(call, phase);
		const result = fixed ? fixed.result : results.get(call.callId);
		const liveTool = fixed ? fixed.live : live.tools.get(call.callId);
		const info = T.describe(call, status, result, liveTool, names);
		const sections = T.detailFor(call, status, result, liveTool);
		row.className = "tool " + status + (call.name === "pi2_setup" ? " setup" : call.name === "pi2_wake" ? " wake" : "");

		// Where the output was scrolled to, so new output does not pull the reader away from what they are reading.
		const oldOutput = row.querySelector(".output");
		const followOutput = !oldOutput || oldOutput.scrollHeight - oldOutput.scrollTop - oldOutput.clientHeight < 8;
		const oldScroll = oldOutput ? oldOutput.scrollTop : 0;

		row.replaceChildren();
		const head = el("div", "row-head");
		head.title = info.title;
		head.appendChild(status === "running" || status === "preparing" ? spinner() : glyph(status === "failed" ? "warning" : info.glyph));
		head.appendChild(labelPieces(info.label));
		if (info.stats) {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(statsElement(info.stats));
		}
		appendToolNote(head, info.note);
		// A command still running: how long it has run, and how long it has been quiet once that is a while (#196). The
		// page ticks it; the engine sends only the times.
		if (status === "running" && liveTool && typeof liveTool.startedAt === "number") {
			const clock = el("span", "tool-clock");
			clock.setAttribute("data-nocopy", "");
			clock.dataset.started = String(liveTool.startedAt);
			clock.dataset.printed = typeof liveTool.lastOutputAt === "number" ? String(liveTool.lastOutputAt) : "";
			head.appendChild(document.createTextNode(" "));
			head.appendChild(clock);
			setClock(clock, Date.now());
			tickClocks();
		}
		// A command's exit code that is not a failure (#182): said, in a quiet colour, and the row stays closed.
		if (info.exit) {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(el("span", "tool-status exited", info.exit));
		}
		// A failed set-up already says so where its line starts.
		if (status === "failed" && call.name !== "pi2_setup") {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(el("span", "tool-status failed", "Failed"));
		} else if (status === "denied") {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(el("span", "tool-status none", "Declined, did not run"));
		} else if (status === "none") {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(el("span", "tool-status none", "No result"));
		}
		// A background command's Output, at the end of the line as a hand-off's Open is, after the chevron.
		const command = fixed ? fixed.command || "" : T.backgroundCommand(call, result);
		const outputLink = command ? outputButton(command) : null;
		if (outputLink) head.appendChild(outputLink);
		// A document that was written: Open and Save a Copy, at the end of its line, as a hand-off's Open is.
		const written = T.documentWritten(call, status, result);
		const documentLinks = written ? documentButtons(written) : null;
		if (documentLinks) head.appendChild(documentLinks);
		row.appendChild(head);
		if (sections.length === 0) return;

		const body = el("div", "row-body tool-body");
		body.id = "body-" + ++bodyCount;
		const toggle = chevron(body.id, info.title);
		head.insertBefore(toggle, outputLink ?? documentLinks);
		row.appendChild(body);
		const liveOutput = liveTool && str(liveTool.output) !== "";
		// A picture that was made is what the call was for, so its row starts open to show it.
		const defaultOpen = status === "failed" || (status === "running" && liveOutput && ["bash", "powershell", "codemode", "pi2_setup"].includes(call.name)) || (status === "done" && call.name === "make_picture");
		const apply = (value) => {
			row.classList.toggle("open", value);
			body.hidden = !value;
			toggle.setAttribute("aria-expanded", String(value));
			if (value && !body.firstChild) {
				fillDetail(body, sections);
				observePictures(body);
			}
		};
		apply(opened.get(key) ?? defaultOpen);
		const output = body.querySelector(".output");
		if (output) {
			const place = () => (output.scrollTop = followOutput ? output.scrollHeight : oldScroll);
			place();
			// A row built before it is in the page has no height yet: one shown with output already running (a set-up
			// or a command still going when the conversation is opened) would otherwise stay at its top.
			if (!row.isConnected) setTimeout(place, 0);
		}
		head.onclick = (event) => {
			if (selectionInside(head) || event.target.closest("a")) return;
			userToggle(row, () => {
				const value = !row.classList.contains("open");
				opened.set(key, value);
				apply(value);
			});
		};
	}

	// MARK: Clocks of running commands

	let clockTimer = 0;

	function setClock(element, now) {
		const printed = element.dataset.printed;
		const clock = T.commandClock(Number(element.dataset.started), printed ? Number(printed) : null, now);
		if (!clock) return;
		const elapsed = element.firstChild || element.appendChild(el("span", "elapsed"));
		if (elapsed.textContent !== clock.elapsed) elapsed.textContent = clock.elapsed;
		let quiet = elapsed.nextSibling;
		if (clock.quiet && !quiet) quiet = element.appendChild(el("span", "quiet"));
		if (quiet && !clock.quiet) quiet.remove();
		else if (quiet && quiet.textContent !== clock.quiet) quiet.textContent = clock.quiet;
		element.title = clock.quiet ? "Running for " + clock.elapsed + ", and nothing printed for " + clock.quiet.replace(/^quiet for /, "") + ". It may be waiting on something, such as a prompt on the screen." : "Running for " + clock.elapsed;
	}

	/** Once a second while a running command's clock is on the page, and not at all otherwise. */
	function tickClocks() {
		if (clockTimer) return;
		clockTimer = setInterval(() => {
			const clocks = document.querySelectorAll(".tool-clock");
			if (clocks.length === 0) {
				clearInterval(clockTimer);
				clockTimer = 0;
				return;
			}
			const now = Date.now();
			for (const clock of clocks) setClock(clock, now);
		}, 1000);
	}

	/** The content behind a row's chevron. */
	function fillDetail(body, sections) {
		for (const section of sections) {
			switch (section.kind) {
				case "status":
					body.appendChild(el("div", "detail-status" + (section.failed ? " failed" : ""), section.text));
					break;
				case "command": {
					const box = detailBox(section.label, () => (section.output !== "" ? section.output : section.command), section.output !== "" ? "output.txt" : null);
					const pre = el("pre", "output" + (section.failed ? " failed" : ""));
					const command = el("span", "command");
					command.appendChild(el("span", "prompt", "$ "));
					command.appendChild(document.createTextNode(section.command));
					pre.appendChild(command);
					if (section.output !== "") pre.appendChild(document.createTextNode("\n" + section.output));
					else if (section.placeholder) {
						pre.appendChild(document.createTextNode("\n"));
						pre.appendChild(el("span", "placeholder", section.placeholder));
					}
					box.appendChild(pre);
					body.appendChild(box);
					break;
				}
				case "text": {
					const box = detailBox(section.label, () => section.text, section.text !== "" ? T.saveName("text", section.label) : null);
					const pre = el("pre", "output" + (section.failed ? " failed" : ""));
					if (section.text !== "") pre.textContent = section.text;
					else pre.appendChild(el("span", "placeholder", section.placeholder || ""));
					box.appendChild(pre);
					body.appendChild(box);
					break;
				}
				case "diff": {
					const box = detailBox(section.label, () => T.diffText(section.diff), "changes.diff");
					box.appendChild(diffElement(section.diff));
					body.appendChild(box);
					break;
				}
				case "images": {
					const strip = el("div", "pictures");
					for (let index = 0; index < Math.min(section.count, 20); index++) {
						strip.appendChild(thumbnail(section.entry, index, section.name || "What the agent saw", section.label || "Screenshot the agent took", true));
					}
					body.appendChild(strip);
					break;
				}
				case "plan": {
					const list = el("ul", "plan");
					for (const step of section.steps) {
						const done = ["done", "completed", "complete"].includes(step.status);
						const active = ["in_progress", "in-progress", "active", "doing", "running"].includes(step.status);
						const li = el("li", "task" + (done ? " done" : active ? " active" : ""));
						const box = el("input");
						box.type = "checkbox";
						box.setAttribute("disabled", "");
						if (done) box.setAttribute("checked", "");
						box.setAttribute("aria-label", done ? "Done" : active ? "In progress" : "Not done");
						li.append(box, document.createTextNode(step.text));
						if (active) li.appendChild(el("span", "muted", " (in progress)"));
						list.appendChild(li);
					}
					body.appendChild(list);
					break;
				}
				case "qa": {
					const qa = el("div", "qa");
					qa.appendChild(el("p", "qa-question", section.question));
					if (section.answer !== "") {
						const answer = el("p", "qa-answer" + (section.failed ? " failed" : ""));
						answer.appendChild(glyph("reply"));
						answer.appendChild(document.createTextNode(section.answer));
						qa.appendChild(answer);
					}
					body.appendChild(qa);
					break;
				}
			}
		}
	}

	/** A box with a label, Copy and, given a file name to offer (`saveAs`), Save, which asks the app where. */
	function detailBox(label, copyText, saveAs = null) {
		const box = el("div", "detail");
		const head = el("div", "detail-head");
		head.setAttribute("data-nocopy", "");
		head.appendChild(el("span", "detail-label", label));
		const buttons = el("span", "head-buttons");
		if (saveAs) {
			const save = button("copy-button", "Save " + (label || "output") + " as a file", "Save" + ELLIPSIS);
			save.addEventListener("click", (event) => {
				event.stopPropagation();
				post({ type: "save", text: copyText(), name: saveAs });
			});
			buttons.appendChild(save);
		}
		const copy = button("copy-button", "Copy " + (label || "output"), "Copy");
		copy.addEventListener("click", (event) => {
			event.stopPropagation();
			post({ type: "copy", text: copyText() });
			copy.textContent = "Copied";
			setTimeout(() => (copy.textContent = "Copy"), 1400);
		});
		buttons.appendChild(copy);
		head.appendChild(buttons);
		box.appendChild(head);
		return box;
	}

	function diffElement(diff) {
		const numbered = diff.lines.some((line) => line.number !== null);
		const pre = el("pre", "output diff" + (numbered ? "" : " unnumbered"));
		const width = String(Math.max(0, ...diff.lines.map((line) => line.number ?? 0))).length;
		diff.lines.forEach((line, index) => {
			const row = el("span", "dl " + line.kind);
			const number = el("span", "ln", line.number === null ? "" : String(line.number).padStart(width, " "));
			number.setAttribute("data-nocopy", "");
			row.appendChild(number);
			const sign = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : line.kind === "gap" ? "" : " ";
			row.appendChild(el("span", "sg", sign));
			row.appendChild(document.createTextNode(line.text + (index < diff.lines.length - 1 ? "\n" : "")));
			pre.appendChild(row);
		});
		return pre;
	}

	// MARK: Hand-offs

	function agentFor(name, id) {
		const lower = name.toLowerCase();
		return names.agents.find((agent) => agent.id === id && id !== "") ?? names.agents.find((agent) => str(agent.name).toLowerCase() === lower || agent.id === name) ?? null;
	}

	function fillDelegate(row, call, phase) {
		const key = "d:" + call.callId;
		const status = statusOf(call, phase);
		const result = results.get(call.callId);
		const liveTool = live.tools.get(call.callId);
		const info = T.delegation(call, result, liveTool);
		const agent = agentFor(info.agentName, info.agentId);
		const who = agent ? str(agent.name) : info.agentName;
		// A wait a message from the person ended has no answer to show: the row says the sub-chat carries on instead.
		const answer = result && !info.waitEnded ? T.subagentAnswer(result.text) : "";
		row.className = "tool delegate " + status;
		row.replaceChildren();

		const head = el("div", "row-head");
		const avatar = el("span", "avatar", who.slice(0, 1).toUpperCase());
		avatar.setAttribute("aria-hidden", "true");
		avatar.setAttribute("data-nocopy", "");
		const colour = agent && COLOUR.test(str(agent.color)) ? agent.color : null;
		if (colour) avatar.style.setProperty("--agent", colour);
		head.appendChild(avatar);
		const label = el("span", "tool-label");
		label.appendChild(document.createTextNode(info.continued ? "Continued with " : "Handed to "));
		label.appendChild(el("span", "name", who));
		const model = agent ? str(agent.model) : "";
		if (model) label.appendChild(el("span", "muted", " " + char(0xb7) + " " + model));
		head.appendChild(label);
		const approval = T.approvalNote(result);
		if (approval) appendToolNote(head, [{ text: approval }]);
		if (status === "running" || status === "preparing") {
			head.appendChild(document.createTextNode(" "));
			const working = el("span", "tool-status working");
			working.appendChild(spinner("Working"));
			working.appendChild(document.createTextNode("Working"));
			head.appendChild(working);
		} else if (info.waitEnded) {
			head.appendChild(document.createTextNode(" "));
			const left = el("span", "tool-status none", "Stopped waiting for your message; still working");
			left.title = "You sent a message, so the agent stopped waiting to read it. The sub-chat carries on, and its answer comes to the agent as a message when it is done.";
			head.appendChild(left);
		} else if (status === "failed") {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(el("span", "tool-status failed", "Did not finish"));
		} else if (status === "denied") {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(el("span", "tool-status none", "Declined, did not start"));
		} else if (status === "none") {
			head.appendChild(document.createTextNode(" "));
			head.appendChild(el("span", "tool-status none", "No result"));
		} else {
			const done = glyph("check", "glyph done-glyph");
			done.setAttribute("aria-hidden", "false");
			done.setAttribute("role", "img");
			done.setAttribute("aria-label", "Finished");
			head.appendChild(done);
		}
		if (info.chat !== null) {
			// Open shows the sub-chat in place of this conversation; Beside splits the pane and shows the two side by side.
			const actions = el("span", "chat-actions");
			const open = button("link-button", `Open ${who}${RSQUO}s sub-chat`, "Open");
			open.title = `Open ${who}${RSQUO}s sub-chat`;
			open.appendChild(glyph("open", "open-glyph"));
			open.addEventListener("click", (event) => {
				event.stopPropagation();
				post({ type: "openChat", id: info.chat });
			});
			actions.appendChild(open);
			const beside = button("link-button", `Open ${who}${RSQUO}s sub-chat in a pane beside this one`, "Beside");
			beside.title = `Open ${who}${RSQUO}s sub-chat in a pane beside this one`;
			beside.appendChild(glyph("beside", "open-glyph"));
			beside.addEventListener("click", (event) => {
				event.stopPropagation();
				post({ type: "openChat", id: info.chat, beside: true });
			});
			actions.appendChild(beside);
			head.appendChild(actions);
		}
		row.appendChild(head);

		const body = el("div", "delegate-body");
		body.id = "body-" + ++bodyCount;
		if (info.task !== "") body.appendChild(el("div", "delegate-task", info.task));
		const answerBox = el("div", "delegate-answer" + (status === "failed" ? " failed" : ""));
		if (answer !== "" && status !== "running") {
			answerBox.appendChild(glyph("reply"));
			answerBox.appendChild(el("div", "answer-text md"));
			body.appendChild(answerBox);
		}
		row.appendChild(body);

		const expandable = answer !== "" || info.task.length > 140;
		if (!expandable) return;
		const toggle = chevron(body.id, `${who}${RSQUO}s answer`);
		head.insertBefore(toggle, info.chat !== null ? head.lastChild : null);
		const apply = (value) => {
			row.classList.toggle("open", value);
			toggle.setAttribute("aria-expanded", String(value));
			const words = answerBox.querySelector(".answer-text");
			if (!words) return;
			words.replaceChildren();
			// Folded, the answer reads as one run of text; opened, it keeps its own lines and formatting.
			if (value) words.appendChild(MD.render(document, answer));
			else MD.renderInline(document, MD.parseInline(T.folded(answer)), words);
		};
		apply(opened.get(key) ?? false);
		const toggleOpen = (event) => {
			if (selectionInside(row) || event.target.closest("a") || event.target.closest(".link-button")) return;
			userToggle(row, () => {
				const value = !row.classList.contains("open");
				opened.set(key, value);
				apply(value);
			});
		};
		head.onclick = toggleOpen;
		answerBox.onclick = toggleOpen;
	}

	// MARK: Waiting on the person

	/** An approval or a question at the point of its call, in the words and with the choices the Inbox uses. */
	function questionCard(pending, call) {
		const approval = pending.kind === "approval";
		const args = isObject(pending.arguments) ? pending.arguments : {};
		const who = str(pending.agentName) || "The agent";
		const app = pending.tool === "computer" && str(args.app) ? str(names.apps[args.app]) || str(args.app) : "";
		const schedule = pending.tool === "schedule_task" ? T.scheduleApproval(pending) : null;
		// A worktree for a sub-chat, which the engine puts in words; the task it would be given follows.
		const worktree = pending.tool === "delegate";
		let request;
		if (app) request = `${who} wants to use ${app}`;
		else if (worktree) request = `${who} wants a worktree for a sub-chat`;
		else if (schedule) request = schedule.request;
		else if (pending.tool === "bash") request = pending.background === true ? `${who} wants to run a command in the background` : `${who} wants to run a command`;
		else if (pending.tool === "write") request = `${who} wants to write a file`;
		else if (pending.tool === "edit") request = `${who} wants to edit a file`;
		else request = `${who} wants to use ${str(pending.tool)}`;
		const title = approval ? request : `${who} has a question`;

		const card = el("div", "card " + (approval ? "approval" : "question"));
		card.setAttribute("role", "group");
		card.setAttribute("aria-label", title);
		const head = el("div", "card-head");
		head.appendChild(el("span", "card-title", title));
		const note = el("span", "card-note", "waits for you " + char(0xb7) + " survives restarts");
		note.setAttribute("data-nocopy", "");
		head.appendChild(note);
		card.appendChild(head);

		if (approval) {
			if (schedule) {
				// When it would run, in the engine's words, then what each run would be told, in full: the person approves
				// the words, and nobody may be watching when they are carried out.
				card.appendChild(el("p", "card-summary words", schedule.when || T.callSummary(args)));
				if (schedule.prompt) card.appendChild(el("p", "card-summary words card-prompt", schedule.prompt));
				const caption = el("p", "card-caption", schedule.caption);
				caption.setAttribute("data-nocopy", "");
				card.appendChild(caption);
			} else if (worktree) {
				card.appendChild(el("p", "card-summary words", str(pending.question) || T.callSummary(args)));
				if (str(args.task)) card.appendChild(el("p", "card-summary words card-prompt", str(args.task)));
			} else {
				// A computer action is described in words by the app that will do it; a command is shown as written.
				const summary = app ? str(pending.question) || T.callSummary(args) : T.callSummary(args);
				card.appendChild(el(app ? "p" : "pre", app ? "card-summary words" : "card-summary", summary));
				// A command that will be left running says so, under the command.
				const keeps = T.backgroundCaption(pending);
				if (keeps) {
					const caption = el("p", "card-caption", keeps);
					caption.setAttribute("data-nocopy", "");
					card.appendChild(caption);
				}
			}
			// What a file will become, so the decision can be made from the card.
			let change = null;
			if (pending.tool === "edit") change = T.diffFromEdits(args);
			if (pending.tool === "write" && typeof args.content === "string") {
				change = { lines: args.content.replace(/\n$/, "").split("\n").map((text) => ({ kind: "add", number: null, text })) };
			}
			if (change && change.lines.length > 0) card.appendChild(diffElement(change)).classList.add("card-diff");
			const choices = el("div", "card-buttons");
			choices.setAttribute("data-nocopy", "");
			const decide = (decision) => {
				for (const b of choices.querySelectorAll("button")) b.disabled = true;
				post({ type: "decide", inbox: pending.id, decision });
			};
			const once = button("btn primary", null, "Allow Once");
			once.addEventListener("click", () => decide("once"));
			choices.appendChild(once);
			const rule = T.ruleOffer(pending);
			if (rule) {
				// Only the choice goes back: the engine makes the rule it offered, whatever this page shows.
				const allowRule = button("btn", null, "Always Allow ");
				allowRule.appendChild(el("code", "", rule.command));
				allowRule.appendChild(document.createTextNode(" " + rule.place));
				// A rule kept for a repository's main checkout also holds in the worktrees pi2 makes from it.
				const where = rule.worktrees ? `in this folder of the repository, in its main checkout and in every worktree pi${char(0xb2)} makes from it,` : "in this folder";
				allowRule.title = `${who} may then run commands that start with ${LDQUO}${rule.command}${RDQUO} ${where} without asking, in this conversation and later ones. Anything more complicated still asks. To undo this, remove it under Allowed commands in the agent${RSQUO}s settings.`;
				allowRule.addEventListener("click", () => decide("rule"));
				choices.appendChild(allowRule);
			}
			// A schedule runs later with no one watching, so each one is a decision of its own: there is no "always".
			// Nor is there one for a request a project's switch asked, which asks each time until the project's Settings
			// say otherwise, and the engine refuses an "always" for it (#553).
			if (!schedule && !T.switchAsked(pending)) {
				const always = button("btn", null, app ? `Always Allow in ${app}` : worktree ? "Always Allow Here" : `Always Allow ${str(pending.tool)} Here`);
				always.title = app ? `Stop asking about ${app} for the rest of this conversation` : worktree ? "Stop asking about worktrees for sub-chats in this conversation" : `Stop asking about ${str(pending.tool)} in this conversation`;
				always.addEventListener("click", () => decide("always"));
				choices.appendChild(always);
			}
			const deny = button("btn danger", null, "Deny");
			deny.addEventListener("click", () => decide("deny"));
			choices.appendChild(deny);
			card.appendChild(choices);
		} else {
			card.appendChild(el("p", "card-question", str(pending.question)));
			card.appendChild(
				answerForm("Type an answer" + ELLIPSIS, false, (text) => {
					post({ type: "answer", inbox: pending.id, text });
					return true;
				}),
			);
		}
		return card;
	}

	/**
	 * The field for an answer in words, and its Send. `send(text)` says whether the words went; once they have, the field
	 * and its button are done with.
	 */
	function answerForm(placeholder, disabled, sendText) {
		const form = el("div", "card-answer");
		form.setAttribute("data-nocopy", "");
		// A text area, so an answer can have line breaks; it starts one line high and grows with them.
		const field = el("textarea", "answer-field");
		field.rows = 1;
		field.placeholder = placeholder;
		field.setAttribute("aria-label", "Your answer");
		field.disabled = disabled;
		const send = button("btn primary", null, "Send");
		send.disabled = true;
		const submit = () => {
			if (field.disabled || field.value.trim() === "") return;
			if (!sendText(field.value)) return;
			field.disabled = true;
			send.disabled = true;
		};
		const fit = () => {
			field.style.height = "auto";
			field.style.height = field.scrollHeight + 2 + "px";
		};
		field.addEventListener("input", () => {
			send.disabled = field.value.trim() === "";
			fit();
		});
		// Return sends; Shift-Return or Option-Return starts a new line, as in the app's message field.
		field.addEventListener("keydown", (event) => {
			const action = K.returnKey(event);
			if (action === "send") {
				event.preventDefault();
				submit();
			} else if (action === "newLine") {
				// Inserted here rather than left to WebKit, which does not break the line for every one of these keys.
				// insertText replaces the selection, can be undone and fires `input`.
				event.preventDefault();
				if (!document.execCommand("insertText", false, "\n")) {
					field.setRangeText("\n", field.selectionStart, field.selectionEnd, "end");
					field.dispatchEvent(new Event("input"));
				}
			} else if (action === "nothing") {
				event.preventDefault();
			}
		});
		send.addEventListener("click", submit);
		form.append(field, send);
		return form;
	}

	// MARK: Presentations (#946)

	/** A `present` call: its card, and the call's own row folded under it, with what the agent was told. */
	function fillPresent(row, call, phase) {
		const view = presentedView(call);
		row.replaceChildren();
		if (!view) return;
		const need = view.question ? view.question.need : "";
		const answer = (message) => {
			presentAnswering.add(need);
			post(message);
			schedule();
		};
		row.appendChild(
			Pr.card(document, view, {
				narrow: NARROW,
				outOfReach: NARROW && outOfReach,
				shown: presentShown.get(call.callId) ?? 0,
				picture: (key) => presentedPictures.get(key),
				answering: need !== "" && presentAnswering.has(need),
				glyph,
				form: answerForm,
				expand: (index, from) => expandPresented(view, index, from),
				select: (index) => {
					presentShown.set(call.callId, index);
					schedule();
				},
				choose: (choice) => answer({ type: "choose", need, choice }),
				answer: (text) => answer({ type: "answer", need, text }),
				// On a phone the page answers nothing: the phone opens its own answer card for the question (#1213).
				open: () => post(Pr.openQuestion(need)),
				// A phone that opens pages opens one on the person's tap (#1294).
				livePages: NARROW && livePages,
				openPage: (index) => post(Pr.openPage(view, index)),
			}),
		);
		// The row reads the version the card shows, which is newer than the call's result once a snapshot is drawn or the
		// question answered; while the call waits for that answer it has been presented, and says so rather than spin.
		const result = results.get(call.callId);
		const status = statusOf(call, phase);
		const details = Pr.asDetails(view);
		const toolRow = el("div", "tool");
		if (result) fillTool(toolRow, call, phase, { status, result: { ...result, details: { ...(isObject(result.details) ? result.details : {}), ...details } } });
		else fillTool(toolRow, call, phase, { status: status === "running" ? "done" : status, result: status === "running" ? { text: "", details } : undefined });
		row.appendChild(toolRow);
	}

	/** Expand, or a click on an item: the app opens the presentation's window at it; on a phone, the lightbox. */
	function expandPresented(view, index, from) {
		if (TOUCH) return openGallery(view, index, from);
		post({ type: "expand", presentation: view.presentation, version: view.version, item: index });
	}

	// MARK: - Pictures

	function thumbnail(entry, index, name, label, wide = false) {
		const key = entry + "/" + index;
		const b = button("thumb" + (wide ? " wide" : ""), "Enlarge: " + label);
		b.removeAttribute("data-nocopy");
		b.setAttribute("data-copy", `[Picture: ${name}]`);
		b.setAttribute("data-picture", key);
		b.title = name;
		const image = el("img");
		image.alt = label;
		b.appendChild(image);
		showPicture(b, pictures.get(key));
		b.addEventListener("click", () => {
			const picture = pictures.get(key);
			if (picture && picture.state === "ready") openLightbox(picture.url, label, b);
		});
		return b;
	}

	function showPicture(b, picture) {
		const image = b.querySelector("img");
		b.classList.toggle("loading", !picture || picture.state === "loading");
		b.classList.toggle("failed", !!picture && picture.state === "failed");
		if (picture && picture.state === "ready" && image.getAttribute("src") !== picture.url) {
			image.src = picture.url;
			image.addEventListener("load", followIfPinned, { once: true });
		}
		if (picture && picture.state === "failed") b.title = "The picture could not be loaded.";
	}

	function picturesSeen(entries, observer) {
		for (const entry of entries) {
			if (!entry.isIntersecting) continue;
			observer.unobserve(entry.target);
			if (entry.target.hasAttribute("data-presented")) requestPresented(entry.target.getAttribute("data-presented"));
			else requestPicture(entry.target.getAttribute("data-picture"));
		}
	}

	const pictureObserver = new IntersectionObserver(picturesSeen, { rootMargin: "400px 0px" });
	/** Presented pictures: on a phone only once on screen, never ahead (`PiPresented.ahead`); on the Mac, as the rest. */
	const presentedObserver = NARROW ? new IntersectionObserver(picturesSeen, { rootMargin: Pr.ahead(true) }) : pictureObserver;

	function observePictures(root) {
		for (const b of root.querySelectorAll("[data-picture], [data-presented]")) {
			if (b.__observed || b.closest("[hidden]")) continue;
			b.__observed = true;
			(b.hasAttribute("data-presented") ? presentedObserver : pictureObserver).observe(b);
		}
	}

	function requestPicture(key) {
		if (!key || pictures.has(key)) return;
		const [entry, index] = key.split("/").map(Number);
		if (!Number.isInteger(entry) || !Number.isInteger(index)) return;
		pictures.set(key, { state: "loading" });
		post({ type: "image", entry, index });
	}

	const PICTURE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

	function receivePicture(message) {
		const key = message.entry + "/" + message.index;
		let picture = { state: "failed" };
		if (typeof message.data === "string" && PICTURE_TYPES.includes(message.mimeType)) {
			try {
				const bytes = Uint8Array.from(atob(message.data), (c) => c.charCodeAt(0));
				picture = { state: "ready", url: URL.createObjectURL(new Blob([bytes], { type: message.mimeType })) };
			} catch {
				picture = { state: "failed" };
			}
		}
		pictures.set(key, picture);
		for (const b of document.querySelectorAll("[data-picture]")) if (b.getAttribute("data-picture") === key) showPicture(b, picture);
	}

	/** Asks the app for a presented picture, or a page's snapshot, as its card nears the screen (#946). */
	function requestPresented(key) {
		const at = Pr.parseKey(key);
		if (!at || presentedPictures.has(key)) return;
		// While a phone's Mac is out of reach nothing is asked for; the card is drawn again when it is reached, and asks then.
		if (!Pr.mayAsk({ phone: NARROW, outOfReach })) return;
		presentedPictures.set(key, { state: "loading" });
		post({ type: "presentedImage", presentation: at.presentation, version: at.version, item: at.item });
	}

	/** A presented picture as the app answered it; an SVG too, which an `<img>` draws without running or loading anything. */
	function receivePresentedPicture(message) {
		const at = message.presented;
		if (typeof at.presentation !== "string" || !Number.isInteger(at.version) || !Number.isInteger(at.item)) return;
		const key = at.presentation + "/" + at.version + "/" + at.item;
		if (!Pr.parseKey(key)) return;
		let picture = { state: "failed" };
		if (typeof message.data === "string" && (PICTURE_TYPES.includes(message.mimeType) || message.mimeType === "image/svg+xml")) {
			try {
				const bytes = Uint8Array.from(atob(message.data), (c) => c.charCodeAt(0));
				picture = { state: "ready", url: URL.createObjectURL(new Blob([bytes], { type: message.mimeType })) };
			} catch {
				picture = { state: "failed" };
			}
		}
		const old = presentedPictures.get(key);
		if (old && old.url) URL.revokeObjectURL(old.url);
		presentedPictures.set(key, picture);
		for (const frame of document.querySelectorAll("[data-presented]")) if (frame.getAttribute("data-presented") === key) Pr.showPicture(frame, picture);
		if (gallery && Pr.key(gallery.view, gallery.index) === key) showGallery();
	}

	// MARK: Lightbox

	const lightbox = document.getElementById("lightbox");
	let lightboxReturn = null;

	/** The picture the lightbox shows, as "entry/index", for Save. */
	let lightboxPicture = "";

	function openLightbox(url, label, from) {
		const image = lightbox.querySelector("img");
		// Only a phone's full screen opens with no picture yet (`showGallery`), which says why in its place.
		if (url) image.src = url;
		else image.removeAttribute("src");
		image.hidden = !url;
		image.alt = label;
		if (fullParts) {
			fullParts.foot.hidden = fullParts.status.hidden = !gallery;
			lightbox.classList.toggle("gallery", !!gallery);
		}
		lightbox.setAttribute("aria-label", label);
		const wasHidden = lightbox.hidden;
		lightbox.hidden = false;
		if (NARROW && wasHidden) post({ type: "pictureFullscreen", open: true });
		lightboxReturn = from;
		lightboxPicture = from ? str(from.getAttribute("data-picture")) : "";
		lightbox.querySelector(".lightbox-save").hidden = lightboxPicture === "";
		lightbox.querySelector(".lightbox-close").focus();
	}

	/**
	 * On a phone, Expand opens a presentation's items in the lightbox, a swipe left or right stepping between them
	 * (#946), and ‹ › at its foot between versions, at the same item (#1213): `{ view, index, from }` while it does.
	 */
	let gallery = null;

	/** The full screen's foot and what it says in place of a picture, made the first time a phone opens it. */
	let fullParts = null;

	function openGallery(view, index, from) {
		gallery = { view, index, from };
		if (!fullParts) {
			const status = el("p", "lightbox-status");
			status.setAttribute("role", "status");
			const foot = el("div", "lightbox-foot");
			lightbox.append(status, foot);
			fullParts = { status, foot };
		}
		showGallery();
	}

	/**
	 * Shows the gallery's item: its picture once it is there, asked for if need be (the item shown alone), or why it is
	 * not; which item and version it is, read again from the presentation's record, which may have changed meanwhile.
	 */
	function showGallery() {
		const list = Pr.versions(presented, gallery.view.presentation);
		const view = list.find((version) => version.version === gallery.view.version) ?? gallery.view;
		const index = Math.min(Math.max(gallery.index, 0), view.items.length - 1);
		gallery.view = view;
		gallery.index = index;
		const item = view.items[index];
		const key = Pr.key(view, index);
		if (Pr.fetchable(item, NARROW)) requestPresented(key);
		const picture = presentedPictures.get(key);
		const where = NARROW ? { phone: true, outOfReach } : {};
		const words = Pr.fullStatus(item, picture, where);
		const label = [item.label, item.caption].filter(Boolean).join(": ") || view.title;
		openLightbox(words === "" ? picture.url : "", label, gallery.from);
		fullParts.status.textContent = words;
		fullParts.status.hidden = words === "";
		const opens = { livePages: NARROW && livePages, outOfReach: NARROW && outOfReach, openPage: (at) => post(Pr.openPage(view, at)) };
		fullParts.foot.replaceChildren(Pr.fullFoot(document, view, index, list, { step: stepGalleryVersion, ...opens }));
	}

	function stepGallery(by) {
		if (!gallery || lightbox.hidden) return;
		const next = gallery.index + by;
		if (next < 0 || next >= gallery.view.items.length) return;
		gallery.index = next;
		showGallery();
	}

	/** ‹ or › in the full screen: the version before or after, at the same item, as the Mac's window steps. */
	function stepGalleryVersion(by) {
		if (!gallery || lightbox.hidden) return;
		const next = Pr.stepVersion(Pr.versions(presented, gallery.view.presentation), gallery.view, gallery.index, by);
		if (!next) return;
		gallery.view = next.view;
		gallery.index = next.index;
		showGallery();
	}

	let swipeFrom = null;
	lightbox.addEventListener("touchstart", (event) => (swipeFrom = event.touches[0] ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null), { passive: true });
	lightbox.addEventListener("touchend", (event) => {
		const touch = event.changedTouches[0];
		if (!swipeFrom || !touch) return;
		const dx = touch.clientX - swipeFrom.x;
		const dy = touch.clientY - swipeFrom.y;
		swipeFrom = null;
		if (Math.abs(dx) >= 40 && Math.abs(dx) >= Math.abs(dy) * 1.5) stepGallery(dx < 0 ? 1 : -1);
	});

	function closeLightbox() {
		gallery = null;
		if (lightbox.hidden) return;
		lightbox.hidden = true;
		if (NARROW) post({ type: "pictureFullscreen", open: false });
		lightbox.querySelector("img").removeAttribute("src");
		if (lightboxReturn) lightboxReturn.focus();
		lightboxReturn = null;
		lightboxPicture = "";
	}

	lightbox.addEventListener("click", closeLightbox);
	// Save asks the app, which fetches the picture from the engine and asks the person where; the lightbox stays open.
	lightbox.querySelector(".lightbox-save").addEventListener("click", (event) => {
		event.stopPropagation();
		const [entry, index] = lightboxPicture.split("/").map(Number);
		if (Number.isInteger(entry) && Number.isInteger(index)) post({ type: "savePicture", entry, index });
	});
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape") closeLightbox();
		else if (event.key === "ArrowRight") stepGallery(1);
		else if (event.key === "ArrowLeft") stepGallery(-1);
	});

	// MARK: - Following the newest

	const scroller = document.scrollingElement || document.documentElement;
	const jump = document.getElementById("jump");
	let pinned = true;
	let ignoreScrollUntil = 0;

	const distanceFromBottom = () => scroller.scrollHeight - scroller.scrollTop - window.innerHeight;

	function scrollToBottom() {
		ignoreScrollUntil = performance.now() + 200;
		scroller.scrollTop = scroller.scrollHeight;
	}

	function followIfPinned() {
		if (pinned) scrollToBottom();
	}

	function updateJump() {
		jump.hidden = pinned || distanceFromBottom() < 120;
	}

	window.addEventListener(
		"scroll",
		() => {
			if (distanceFromBottom() < 40) pinned = true;
			else if (performance.now() > ignoreScrollUntil) pinned = false;
			updateJump();
			// Nearing the top of what the page has: the entries before it, if there are any (#440).
			askIfNearTop();
		},
		{ passive: true },
	);
	// Scrolling up to read stops following at once, even while new content keeps scrolling the page down.
	window.addEventListener(
		"wheel",
		(event) => {
			if (event.deltaY < 0) {
				pinned = false;
				ignoreScrollUntil = 0;
			}
		},
		{ passive: true },
	);
	window.addEventListener("keydown", (event) => {
		if (["PageUp", "ArrowUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) {
			if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) {
				pinned = false;
				ignoreScrollUntil = 0;
			}
		}
	});
	window.addEventListener("resize", followIfPinned);

	jump.addEventListener("click", () => {
		pinned = true;
		ignoreScrollUntil = performance.now() + 1000;
		scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
		updateJump();
	});

	/** Opens or closes a row the person clicked, keeping the row where it was on screen. */
	function userToggle(row, change) {
		const before = row.getBoundingClientRect().top;
		change();
		const after = row.getBoundingClientRect().top;
		if (after !== before) scroller.scrollTop += after - before;
		ignoreScrollUntil = performance.now() + 200;
		pinned = distanceFromBottom() < 40;
		observePictures(row);
		updateJump();
	}

	// MARK: - Links, copying

	document.addEventListener("click", (event) => {
		const target = event.target instanceof Element ? event.target : null;
		// A file on this Mac: the app makes the path whole and shows it in Finder, or says it is gone (#451).
		const file = target && MD.fileUnder(target);
		if (file && !file.code) {
			event.preventDefault();
			post({ type: "showFile", path: file.path });
			return;
		}
		const link = target && target.closest("a[href]");
		if (link) {
			event.preventDefault();
			const url = MD.safeURL(link.getAttribute("href"));
			if (url) post({ type: "openLink", url });
			return;
		}
		const save = target && target.closest('[data-action="save-code"]');
		if (save) {
			const box = save.closest(".codeblock");
			const code = box?.querySelector("pre code");
			// The language the fence named, as its label shows it, gives the name offered (code.py).
			if (code) post({ type: "save", text: codeText(code), name: T.saveName("code", box.querySelector(".code-lang")?.textContent) });
			return;
		}
		const copy = target && target.closest('[data-action="copy-code"]');
		if (copy) {
			const code = copy.closest(".codeblock")?.querySelector("pre code");
			if (code) {
				post({ type: "copy", text: codeText(code) });
				copy.textContent = "Copied";
				setTimeout(() => (copy.textContent = "Copy"), 1400);
			}
		}
	});
	// Middle clicks and the like on a link do nothing here; the app opens links only through the click above.
	document.addEventListener("auxclick", (event) => {
		if (event.target instanceof Element && event.target.closest("a[href], a[data-file]")) event.preventDefault();
	});

	// A file link has no address, so Return on it is the page's to handle, as a click.
	document.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" || !(event.target instanceof Element) || !event.target.matches("a[data-file]")) return;
		const file = MD.fileUnder(event.target);
		if (!file) return;
		event.preventDefault();
		post({ type: "showFile", path: file.path });
	});

	// The app adds Show in Finder, Open and Copy Path to the menu WebKit is about to show, for the file under the pointer:
	// a file link, or a path written as code. Every right-click says what it was on, so a menu over anything else never
	// takes the items meant for an earlier one.
	document.addEventListener("contextmenu", (event) => {
		const file = event.target instanceof Node ? MD.fileUnder(event.target) : null;
		post(file ? { type: "fileMenu", path: file.path, code: file.code } : { type: "fileMenu" });
		// On a side chat's message, Send to the Orchestrator goes in the menu too, where a message's other actions are (#1271).
		const message = names.sideChat && names.sideChat.canSend && event.target instanceof Element ? event.target.closest("[data-send]") : null;
		if (message) post({ type: "messageMenu", entry: Number(message.getAttribute("data-send")) });
	});

	// MARK: - Notices

	const notice = document.getElementById("notice");
	let noticeTimer = 0;

	/** A short line from the app at the foot of the page, such as a file that is no longer there; it goes by itself. */
	function showNotice(text) {
		if (!notice) return;
		clearTimeout(noticeTimer);
		notice.textContent = text.slice(0, 600);
		notice.hidden = text.trim() === "";
		if (!notice.hidden) noticeTimer = setTimeout(() => (notice.hidden = true), 6000);
	}
	if (notice) notice.addEventListener("click", () => showNotice(""));
	document.addEventListener("dragstart", (event) => {
		if (event.target instanceof Element && event.target.closest("img")) event.preventDefault();
	});

	function codeText(code) {
		let out = "";
		const walk = (node) => {
			if (node.nodeType === 3) out += node.data;
			else if (node.nodeType === 1 && !node.hasAttribute("data-nocopy")) for (const child of node.childNodes) walk(child);
		};
		walk(code);
		return out;
	}

	document.addEventListener("copy", (event) => {
		const active = document.activeElement;
		if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) return;
		const selection = window.getSelection();
		if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
		const fragment = document.createDocumentFragment();
		for (let i = 0; i < selection.rangeCount; i++) fragment.appendChild(selection.getRangeAt(i).cloneContents());
		const text = C.plainText(fragment);
		const holder = document.createElement("div");
		holder.appendChild(C.cleanForHTML(fragment, document));
		event.clipboardData.setData("text/plain", text);
		event.clipboardData.setData("text/html", holder.innerHTML);
		event.preventDefault();
	});

	/** What a select-all would copy. For checking the page from outside; changes nothing. */
	function selectedText() {
		const selection = window.getSelection();
		if (!selection || selection.rangeCount === 0) return "";
		const fragment = document.createDocumentFragment();
		for (let i = 0; i < selection.rangeCount; i++) fragment.appendChild(selection.getRangeAt(i).cloneContents());
		return C.plainText(fragment);
	}
	Object.defineProperty(window, "pi2Selection", { value: selectedText, writable: false, configurable: false });

	post({ type: "ready" });
})();
