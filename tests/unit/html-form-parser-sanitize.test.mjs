// R-04 guardrail: the ask-form HTML parser must refuse nested bypass payloads.
// A single regex pass only deletes the outer payload and lets the inner one
// recombine (`<scr<script></script>ipt>` -> `<script>`), so these cases pin the
// fixed-point sanitizer, not one particular regex.

import { describe, expect, test } from "bun:test";

import { parseAskHtmlForm } from "../../host-omp-ui/src/station/domain/html-form-parser.mjs";

const DANGEROUS_TAG = /<\s*(?:script|style|iframe|object|embed|frame|frameset|applet|noscript|base|meta|link)\b/i;
const EVENT_HANDLER = /\son[a-z]+\s*=/i;
const DANGEROUS_URI = /(?:javascript|vbscript|data)\s*:/i;

// A browser resolves character references before it looks at an attribute, so
// the model is checked the way a browser would read it: `javascript&colon;`
// and `java&Tab;script:` must not look harmless just because the payload is
// spelled with entities. Decoding here is deliberately independent of the
// parser's own table, so a missing entity cannot be hidden by the same gap.
const TEST_ENTITIES = {
	amp: "&",
	AMP: "&",
	lt: "<",
	LT: "<",
	gt: ">",
	GT: ">",
	quot: '"',
	QUOT: '"',
	apos: "'",
	nbsp: "\u00a0",
	colon: ":",
	COLON: ":",
	Tab: "\t",
	TAB: "\t",
	NewLine: "\n",
	NEWLINE: "\n",
	sol: "/",
};

function decodeHtmlEntities(text) {
	return String(text)
		.replace(
			/&([a-zA-Z][a-zA-Z0-9]*);/g,
			(whole, name) => TEST_ENTITIES[name] ?? TEST_ENTITIES[name.toLowerCase()] ?? whole,
		)
		.replace(/&#x([0-9a-f]+);?/gi, (whole, hex) => {
			const code = parseInt(hex, 16);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		})
		.replace(/&#([0-9]+);?/g, (whole, dec) => {
			const code = parseInt(dec, 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		});
}

function assertInert(html) {
	const parsed = parseAskHtmlForm(html);
	const serialized = decodeHtmlEntities(JSON.stringify(parsed));
	expect({ html, match: serialized.match(DANGEROUS_TAG) }).toEqual({ html, match: null });
	expect({ html, match: serialized.match(EVENT_HANDLER) }).toEqual({ html, match: null });
	expect({ html, match: serialized.match(DANGEROUS_URI) }).toEqual({ html, match: null });
	return parsed;
}

function assertInertWithSource(html) {
	const parsed = assertInert(html);
	// The parser must not hand a caller a field carrying the payload either.
	for (const field of parsed.fields) {
		const fieldText = decodeHtmlEntities(JSON.stringify(field));
		expect({ html, field: field.name, tag: fieldText.match(DANGEROUS_TAG) }).toEqual({
			html,
			field: field.name,
			tag: null,
		});
		expect({ html, field: field.name, uri: fieldText.match(DANGEROUS_URI) }).toEqual({
			html,
			field: field.name,
			uri: null,
		});
	}
	return parsed;
}

describe("html-form-parser — R-04 nested sanitize bypass", () => {
	test("nested script tags cannot recombine into script", () => {
		assertInert("<scr<script></script>ipt>alert(1)</scr<script></script>ipt>");
		assertInert("<form><label><scr<script>ipt>alert(1)</script></label></form>");
		assertInert("<script><script>alert(1)</script></script>");
		// Deep nesting: each pass removes one layer, the fixed point removes all.
		const deep = `${"<scr".repeat(8)}ipt>alert(1)</script>${"</scr".repeat(8)}ipt>`;
		assertInert(deep);
	});

	test("mixed case and whitespace variants are removed", () => {
		assertInert("<ScRiPt>alert(1)</sCrIpT>");
		assertInert("< script >alert(1)</ script >");
		assertInert("<SCRIPT SRC=//evil.example/x.js></SCRIPT>");
		assertInert("<style>body{background:url(javascript:alert(1))}</style>");
		assertInert("<iframe src=//evil.example></iframe>");
		assertInert("<object data=//evil.example></object>");
		assertInert("<embed src=//evil.example>");
	});

	test("nested event handler attributes are removed whole", () => {
		assertInert('<img src=x ononerror=error=alert(1)>');
		assertInert('<img src="x" onerror="alert(1)">');
		assertInert("<img src=x onerror=alert(1)>");
		assertInert('<div onclick="javascript:alert(1)">x</div>');
		assertInert('<svg onload = "alert(1)"></svg>');
		assertInert('<input name="a" ONFOCUS="alert(1)" />');
	});

	test("nested dangerous URL protocols cannot survive", () => {
		assertInert('<a href="javajavascript:script:alert(1)">x</a>');
		assertInert('<a href="javascript:alert(1)">x</a>');
		assertInert('<a href="vbscript:msgbox(1)">x</a>');
		assertInert('<a href="data:text/html,<script>alert(1)</script>">x</a>');
		assertInert('<a href="javascript&colon;alert(1)">x</a>');
		assertInert('<a href="java\nscript:alert(1)">x</a>');
		assertInert('<a href="  JAVASCRIPT :alert(1)">x</a>');
		assertInert('<img src="javascript:alert(1)">');
		assertInert('<a href="javavbscript:script:msgbox(1)">x</a>');
	});

	test("named character references cannot hide a dangerous scheme", () => {
		// Verifier repro: `&colon;` and `&Tab;` are decoded by the browser before
		// the URL is resolved, so these attributes must be refused, not carried.
		const repro = assertInert(
			'<input name="a" placeholder="javascript&colon;alert(1)" value="&#x6a;avascript&colon;alert(1)"><a href="java&Tab;script:alert(1)">x</a>',
		);
		expect(repro.byName.get("a")?.placeholder).toBeUndefined();
		expect(repro.byName.get("a")?.value).toBeUndefined();

		for (const html of [
			'<a href="javascript&colon;alert(1)">x</a>',
			'<a href="java&Tab;script:alert(1)">x</a>',
			'<a href="java&NewLine;script:alert(1)">x</a>',
			'<a href="java&tab;script:alert(1)">x</a>',
			'<a href="vbscript&colon;msgbox(1)">x</a>',
			'<a href="data&colon;text/html,<script>alert(1)</script>">x</a>',
			// A numeric reference needs no closing semicolon in a browser.
			'<a href="jav&#x61script:alert(1)">x</a>',
			'<img src="javascript&#58alert(1)">',
			'<input name="v" value="java&Tab;script&colon;alert(1)" />',
			'<input name="w" placeholder="vbscript&colon;msgbox(1)" />',
			'<textarea name="t">javascript&colon;alert(1)</textarea>',
			'<p title="javascript&colon;alert(1)">x</p>',
		]) {
			assertInert(html);
		}

		// Safe text that merely uses the colon entity is preserved, decoded.
		const safe = parseAskHtmlForm('<input name="s" placeholder="Note&colon; be brief" />');
		expect(safe.byName.get("s")?.placeholder).toBe("Note: be brief");
	});

	test("comment-wrapped and encoded markup cannot smuggle a tag", () => {
		assertInert("<!--<script>alert(1)</script>-->");
		assertInert("&lt;script&gt;alert(1)&lt;/script&gt;");
		const parsed = assertInertWithSource("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
		expect(JSON.stringify(parsed.contexts)).not.toMatch(DANGEROUS_TAG);
	});

	test("legitimate ask-form HTML is preserved intact", () => {
		const html = [
			"<form><fieldset><legend>Details</legend>",
			'<input id="name" name="name" type="text" placeholder="Your name" required maxlength="40" />',
			"<label>Name</label>",
			'<select name="kind"><option value="a" selected>A</option><option value="b">B</option></select>',
			'<textarea name="notes" required>hello</textarea>',
			"</fieldset></form>",
			"<table><tbody><tr><th>Key</th><td>Value</td></tr></tbody></table>",
			"<ul><li>one</li><li>two</li></ul>",
			'<p>Pick <a href="https://example.com/docs">docs</a></p>',
			'<pre class="mermaid">graph TD; A-->B;</pre>',
		].join("");

		const parsed = parseAskHtmlForm(html);
		const byName = parsed.byName;

		expect(byName.get("name")?.type).toBe("text");
		expect(byName.get("name")?.required).toBe(true);
		expect(byName.get("name")?.placeholder).toBe("Your name");
		expect(byName.get("name")?.maxlength).toBe("40");
		expect(byName.get("name")?.label).toBe("Name");

		expect(byName.get("kind")?.type).toBe("select");
		expect(byName.get("kind")?.options.map((option) => option.value)).toEqual(["a", "b"]);
		expect(byName.get("kind")?.value).toBe("a");

		expect(byName.get("notes")?.type).toBe("textarea");
		expect(byName.get("notes")?.value).toBe("hello");
		expect(byName.get("notes")?.required).toBe(true);

		// Contexts: paragraph, list, table, and the mermaid block all survive.
		expect(parsed.contexts).toContainEqual({ type: "list", items: ["one", "two"] });
		expect(parsed.contexts).toContainEqual({ type: "table", rows: [["Key", "Value"]] });
		expect(parsed.contexts.some((context) => context.type === "pre" && context.text === "graph TD; A-->B;")).toBe(true);
		expect(parsed.contexts.some((context) => context.type === "paragraph" && context.text.includes("docs"))).toBe(true);

		// Safe https links are not stripped with the dangerous schemes.
		const link = assertInert(html);
		expect(link.fields.length).toBe(3);
	});

	test("safe attributes inside a hostile document still parse", () => {
		const parsed = parseAskHtmlForm(
			'<form><input name="ok" type="number" min="1" max="9" onchange="alert(1)" /></form>',
		);
		expect(parsed.byName.get("ok")?.type).toBe("number");
		expect(parsed.byName.get("ok")?.min).toBe("1");
		expect(parsed.byName.get("ok")?.max).toBe("9");
	});

	test("prose keeps its colons; only real schemes are refused", () => {
		// `metadata:` is a word, not a scheme — a naive /data:/ test eats it.
		const prose = parseAskHtmlForm('<p>Provide metadata: author, license</p>');
		expect(prose.contexts).toEqual([{ type: "paragraph", text: "Provide metadata: author, license" }]);

		const placeholder = parseAskHtmlForm('<input name="a" type="text" placeholder="Note: be brief" />');
		expect(placeholder.byName.get("a")?.placeholder).toBe("Note: be brief");

		const times = parseAskHtmlForm('<input name="at" type="text" placeholder="10:30" pattern="^\\d+:\\d+$" />');
		expect(times.byName.get("at")?.placeholder).toBe("10:30");
		expect(times.byName.get("at")?.pattern).toBe("^\\d+:\\d+$");

		// A bare `<` is text, never a tag: it cannot open a dangerous element.
		const brackets = assertInert("<p>1 < 2 <script> 3 > 2</p>");
		expect(brackets.fields).toEqual([]);

		// A URL attribute with an unknown scheme is refused rather than resolved.
		expect(parseAskHtmlForm('<a href="metadata:x">y</a><p>t</p>').contexts).toEqual([
			{ type: "paragraph", text: "t" },
		]);
		expect(parseAskHtmlForm('<a href="https://example.com/a?b=1">y</a><p>t</p>').contexts).toEqual([
			{ type: "paragraph", text: "t" },
		]);
	});

	test("a scheme spelled in text is never carried by the parsed model", () => {
		// Deleting an outer token must not *create* one (`javajavascript:script:`).
		for (const html of [
			"<p>Use javascript:alert(1) here</p>",
			"<p>javajavascript:script:alert(1)</p>",
			"<ul><li>vbscript:msgbox</li></ul>",
			"<textarea name=\"t\">see javajavascript:script:alert(1)</textarea>",
			"<pre>data:text/html,x</pre>",
		]) {
			assertInert(html);
		}
	});

	test("deeply nested payloads either clean completely or drop the document", () => {
		// Well-formed nesting is removed by one pass, at any depth.
		for (const depth of [1, 5, 16, 40, 200]) {
			const html = `<p>${"<script>".repeat(depth)}alert(1)${"</script>".repeat(depth)}</p><p>tail</p>`;
			expect(parseAskHtmlForm(html).contexts).toEqual([{ type: "paragraph", text: "tail" }]);
		}
		// Malformed nesting past the pass cap fails closed: nothing is returned.
		const beyond = parseAskHtmlForm(`${"<scr".repeat(64)}ipt>alert(1)${"</scr".repeat(64)}ipt>`);
		expect(beyond.fields).toEqual([]);
		expect(beyond.contexts).toEqual([]);
	});
});
