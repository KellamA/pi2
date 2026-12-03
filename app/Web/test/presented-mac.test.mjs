
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import Pr from "../transcript/presented.js";
import { document, elements, fire, html } from "./fakedom.mjs";

// The Mac's card, as it was before the phone's form was added (#1213, piece 3): what the page builds for the Mac,
// serialized, must stay exactly as `presented-mac.html` has it. A change made for the phone that reaches the Mac's
// card, its words, its frames, its marks or its question, shows here as a difference.

const picture = (label, name, caption, extra = {}) => ({
	label, caption, kind: "picture", name, mimeType: "image/png", sha256: "a".repeat(64), bytes: 212_000, files: 1, width: 1440, height: 900, snapshot: null, drawn: null, ...extra,
});
const page = (label, name, caption, snapshot = { state: "drawn", sha256: "b".repeat(64) }, drawn = { loadMs: 400, blank: false, console: [], blocked: [] }) => ({
	label, caption, kind: "page", name, mimeType: "text/html", sha256: "c".repeat(64), bytes: 1_200_000, files: 7, width: 1280, height: 900, snapshot, drawn,
});
const ITEMS = [
	picture("A", "mockups/signin-a.png", "Today's form in a card, on a soft wash"),
	page("B", "mockups/signin-b/index.html", "The product's promise beside the form"),
	picture("C", "mockups/signin-c.svg", "Nothing but the fields, large type", { mimeType: "image/svg+xml" }),
];
const QUESTION = { text: "Which one should I build?", choices: [{ id: "1", label: "Use A" }, { id: "2", label: "Use B" }, { id: "3", label: "Use C" }], words: true, need: "q-7", answer: null };
const version = (n, callId, extra = {}) => ({ version: n, callId, createdAt: 0, title: "Sign-in screen, three layouts", items: ITEMS, question: null, ...extra });
const records = (list) => new Map(Pr.readRecords(list).map((r) => [r.id, r]));

function ui(over = {}) {
	const asked = [];
	return {
		asked,
		narrow: false,
		shown: 0,
		picture: () => undefined,
		answering: false,
		glyph: (name, className) => {
			const svg = document.createElement("svg");
			svg.setAttribute("class", className);
			svg.setAttribute("data-glyph", name);
			return svg;
		},
		form: (placeholder, disabled, send) => {
			const form = document.createElement("div");
			form.setAttribute("class", "card-answer");
			form.setAttribute("data-placeholder", placeholder);
			form.disabled = disabled;
			form.send = send;
			return form;
		},
		expand: (index) => asked.push(["expand", index]),
		select: (index) => asked.push(["select", index]),
		choose: (id) => asked.push(["choose", id]),
		answer: (text) => asked.push(["answer", text]),
		...over,
	};
}

/** Every card the Mac draws for the fixture, each as the page builds it, with the frames' ratios and own widths. */
function macCards() {
	const map = records([
		{ id: "p2", versions: [version(1, "c1"), version(2, "c2", { question: QUESTION })], network: false },
		{ id: "p3", versions: [version(1, "c3", { question: { ...QUESTION, need: "q-8", answer: { chose: "Use B" } } })], network: false },
		{ id: "p4", versions: [version(1, "c4", { items: [picture("A", "shots/one.png", "One alone", { width: 1179, height: 2556 })] })], network: false },
		{ id: "p5", versions: [version(1, "c5", { items: [page("A", "a/index.html", "Pending", { state: "pending" }, null), page("B", "b/index.html", "", { state: "failed", reason: "Too slow" }, null)] })], network: false },
	]);
	const states = new Map([["p2/1/0", { state: "ready", url: "blob:pi2/1" }], ["p2/1/2", { state: "failed" }], ["p2/2/2", { state: "ready", url: "blob:pi2/svg" }]]);
	const cards = [
		Pr.card(document, Pr.forCall(map, "c1", null), ui({ picture: (key) => states.get(key) })),
		Pr.card(document, Pr.forCall(map, "c2", null), ui({ picture: (key) => states.get(key) })),
		Pr.card(document, Pr.forCall(map, "c2", null), ui({ answering: true })),
		Pr.card(document, Pr.forCall(map, "c3", null), ui()),
		Pr.card(document, Pr.forCall(map, "c4", null), ui()),
		Pr.card(document, Pr.forCall(map, "c5", null), ui()),
	];
	// A picture that comes later, into a frame already drawn.
	const later = elements(cards[0]).filter((e) => e.getAttribute("data-presented") === "p2/1/1")[0];
	Pr.showPicture(later, { state: "ready", url: "blob:pi2/2" });
	return cards
		.map((card) => {
			const frames = elements(card).filter((e) => e.className.startsWith("pa-frame"));
			const styles = frames.map((f) => `--ratio:${f.style.getPropertyValue("--ratio")} --own-width:${f.style.getPropertyValue("--own-width")}`).join("\n");
			return html(card) + "\n" + styles;
		})
		.join("\n\n");
}

test("the Mac's card is as it was before the phone's form: words, frames, marks and question", () => {
	const golden = readFileSync(new URL("presented-mac.html", import.meta.url), "utf8");
	assert.equal(macCards() + "\n", golden);
});

test("on the Mac a choice answers, once, and the words go once: the phone's message is never posted", () => {
	const map = records([{ id: "p2", versions: [version(2, "c2", { question: QUESTION })], network: false }]);
	const handlers = ui({ open: () => handlers.asked.push(["open"]) });
	const card = Pr.card(document, Pr.forCall(map, "c2", null), handlers);
	const buttons = elements(card).filter((e) => e.localName === "button" && /^Use /.test(e.textContent));
	fire(buttons[0], "click");
	fire(buttons[1], "click");
	assert.deepEqual(handlers.asked, [["choose", "1"]]);
	assert.ok(buttons.every((b) => b.disabled));
	// What the Mac's frames and marks say, by the same calls the page makes.
	assert.equal(Pr.pageMark(ITEMS[1]), "Page · 1280×900");
	assert.equal(Pr.fetchable(ITEMS[2]), true, "the Mac shows an SVG");
	assert.equal(Pr.placeholder(ITEMS[0], undefined), "");
	assert.equal(Pr.placeholder(ITEMS[0], { state: "failed" }), "Not available");
});

test("the Mac's card is unchanged by a phone's livePages (#1294): the page gives it only on a phone, and the card ignores it off one", () => {
	// Were the Mac's page ever to pass it, the card would still be the golden one.
	const golden = readFileSync(new URL("presented-mac.html", import.meta.url), "utf8");
	const real = Pr.card;
	try {
		Pr.card = (doc, v, handlers) => real(doc, v, { ...handlers, livePages: true, outOfReach: true, openPage: () => assert.fail("not on the Mac") });
		assert.equal(macCards() + "\n", golden);
	} finally {
		Pr.card = real;
	}
	// And the page reads `livePages` only on a phone, and gives it to the card and the full screen only there.
	const source = readFileSync(new URL("../transcript/transcript.js", import.meta.url), "utf8");
	const code = source.replace(/^\s*(\/\/|\/\*\*?|\*).*$/gm, "");
	assert.deepEqual(code.match(/.*livePages = .*/g).map((line) => line.trim()), [
		"let livePages = false;",
		'if (NARROW && typeof message.livePages === "boolean") livePages = message.livePages;',
	]);
	const given = code.match(/livePages: [^,}]+/g) ?? [];
	assert.ok(given.length >= 2, "the card's and the full screen's");
	for (const g of given) assert.equal(g, "livePages: NARROW && livePages");
});
