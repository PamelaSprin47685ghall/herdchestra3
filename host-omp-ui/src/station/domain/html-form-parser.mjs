// The `ask` tool ships a model-authored HTML form. This module turns that HTML
// into a safe, structured form model. It never forwards executable markup: the
// browser receives data, not an `innerHTML` string.

// One pass of a regex is not a sanitizer: nested payloads such as
// `<scr<script></script>ipt>` only recombine into `<script>` after the first
// removal, and `javajavascript:script:` only becomes `javascript:` then. The
// sanitizer therefore walks the document linearly, repeatedly, until one pass
// changes nothing, and a document that has not settled after
// MAX_SANITIZE_PASSES is dropped whole (fail closed). Leftover dangerous markup
// after convergence drops it too: a caller never receives half-cleaned HTML.
const MAX_SANITIZE_PASSES = 16;

const DANGEROUS_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "frame",
  "frameset",
  "applet",
  "noscript",
  "base",
  "meta",
  "link",
]);

// Only a URL-bearing attribute can execute a scheme. Text attributes such as
// `placeholder="Note: be brief"` legitimately contain a colon, so they are not
// scheme-checked — they are never rendered as markup or as a link target.
const URL_ATTRS = new Set([
  "href",
  "src",
  "srcset",
  "action",
  "formaction",
  "poster",
  "background",
  "xlink:href",
  "cite",
  "longdesc",
  "usemap",
  "codebase",
  "data",
]);
const SAFE_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
const SCHEME = /^([a-z][a-z0-9+.-]*):/;
// Refused in any attribute value, not only in a URL: the parsed model must not
// carry an executable scheme even as text. The boundary rules matter —
// `metadata: 5` is prose, `about:data:` is not, and `javascript:` hides behind
// another word (`javajavascript:script:`) until the outer one is deleted.
const DANGEROUS_SCHEME = /(?:javascript|vbscript)\s*:|(?:^|[^\w])data\s*:/i;
const JS_SCHEME = /(?:javascript|vbscript)\s*:/gi;
const DATA_SCHEME = /(^|[^\w])(data\s*:)/gi;
// Markup spelled inside a URL attribute is the recombination channel a nested
// payload needs; a real URL never contains an angle bracket.
const ANGLE = /[<>]/;
// Browsers drop whitespace and control characters inside a scheme, so
// `java\nscript :` is still `javascript:`. Decoding references first catches
// `javascript&colon;` and `&#58;` spellings of the same scheme.
const CONTROLS = /[\u0000-\u0020\u007f]+/g;
// Broader than parseAttrs on purpose: an unquoted value may contain `=` in a
// hostile document, and swallowing it removes the whole handler, not half.
const SCRUB_ATTR =
  /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
const TAG_NAME_CHAR = /[a-zA-Z0-9:_.-]/;
const SPACE = /\s/;

// A scheme can be spelled with character references, and a browser resolves
// them before it looks at the URL: `javascript&colon;` renders as
// `javascript:`, and `java&Tab;script:` renders as a scheme with a stripped
// tab. Decoding only `&amp;`/`&lt;` leaves those spellings looking harmless to
// the validator and executable in the browser, so every named reference that
// can spell punctuation or URL-whitespace is decoded to the character it names
// (HTML named references are case-sensitive; matching case-insensitively only
// decodes more, which is fail-closed here).
const NAMED_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
  ["colon", ":"],
  ["semi", ";"],
  ["sol", "/"],
  ["bsol", "\\"],
  ["lpar", "("],
  ["rpar", ")"],
  ["lsqb", "["],
  ["rsqb", "]"],
  ["lbrack", "["],
  ["rbrack", "]"],
  ["lcub", "{"],
  ["rcub", "}"],
  ["num", "#"],
  ["percnt", "%"],
  ["ast", "*"],
  ["plus", "+"],
  ["comma", ","],
  ["period", "."],
  ["hyphen", "-"],
  ["lowbar", "_"],
  ["grave", "`"],
  ["equals", "="],
  ["quest", "?"],
  ["excl", "!"],
  ["commat", "@"],
  ["dollar", "$"],
  ["Hat", "^"],
  ["verbar", "|"],
  ["vert", "|"],
  ["tilde", "~"],
  ["Tab", "\t"],
  ["NewLine", "\n"],
  ["ensp", "\u2002"],
  ["emsp", "\u2003"],
  ["emsp13", "\u2004"],
  ["emsp14", "\u2005"],
  ["numsp", "\u2007"],
  ["puncsp", "\u2008"],
  ["thinsp", "\u2009"],
  ["hairsp", "\u200a"],
  ["ZeroWidthSpace", "\u200b"],
  ["zwnj", "\u200c"],
  ["zwj", "\u200d"],
  ["lrm", "\u200e"],
  ["rlm", "\u200f"],
  ["NoBreak", "\u2060"],
]);

function decodeNamedEntity(name) {
  return NAMED_ENTITIES.get(name) ?? NAMED_ENTITIES.get(name.toLowerCase());
}

function decodeEntities(text) {
  return String(text)
    // One pass, like the tokenizer: `&amp;colon;` is the literal text
    // `&colon;` in a browser, so decoding it twice would be wrong.
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (whole, name) => decodeNamedEntity(name) ?? whole)
    // A scheme can be spelled with character references (`jav&#97;script;`), so
    // numeric references are decoded too — an entity is the character it names.
    // Browsers decode numeric references even without the closing semicolon
    // (`jav&#x61script:` is `javascript:`), so the semicolon is optional.
    .replace(/&#x([0-9a-f]+);?/gi, (whole, hex) => decodeCodePoint(parseInt(hex, 16), whole))
    .replace(/&#([0-9]+);?/g, (whole, dec) => decodeCodePoint(parseInt(dec, 10), whole));
}

function decodeCodePoint(code, whole) {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
}

// Deleting one scheme token can *form* another (`javajavascript:script:` loses
// its outer word and becomes `javascript:`), so redaction runs to a fixed point
// too. Displayed text is inert in React, but the model must not spell a scheme
// a later consumer could resolve as a link.
function redactSchemes(text) {
  let current = String(text);
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const next = current.replace(JS_SCHEME, "").replace(DATA_SCHEME, (_whole, lead) => lead);
    if (next === current) return next;
    current = next;
  }
  return "";
}

function stripTags(text) {
  // A document can encode its markup (`&lt;script&gt;`); decode after removing
  // the literal tags, then let the same sanitizer look at what appeared.
  const decoded = decodeEntities(String(text).replace(/<[^>]*>/g, " "));
  return redactSchemes(sanitize(decoded)).replace(/\s+/g, " ").trim();
}

/**
 * Reads one tag starting at `start` (a known `<`), without ever backtracking:
 * every character belongs to at most one tag per pass, so a hostile document
 * with thousands of unterminated `<` cannot become quadratic. Returns null when
 * this `<` does not begin a well-formed tag; the caller then emits it as text.
 */
function readTag(html, start) {
  let index = start + 1;
  let closing = false;
  if (html[index] === "/") {
    closing = true;
    index += 1;
  }
  const nameStart = index;
  while (index < html.length && TAG_NAME_CHAR.test(html[index])) index += 1;
  const name = html.slice(nameStart, index).toLowerCase();
  if (!name) return null;
  // A quoted attribute value may contain `>` or `<`, so the end is found with
  // quote state; a bare `<` means this was text, not a tag.
  let quote = "";
  while (index < html.length) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "<") {
      return null;
    } else if (char === ">") {
      return { name, closing, end: index + 1 };
    }
    index += 1;
  }
  return null;
}

function safeAttribute(name, rawValue) {
  // Event handlers are refused by prefix, not by a list: `ononerror` is a
  // handler as soon as the outer `on` is removed by a nested bypass.
  if (name.startsWith("on")) return false;
  // Inline CSS can reach `url(javascript:...)`; a form never needs it.
  if (name === "style") return false;
  // Browsers drop whitespace and control characters inside a scheme, so
  // `java\nscript :` is still `javascript:`. Decoding references first catches
  // `javascript&colon;` and `&#58;` spellings of the same scheme.
  const value = decodeEntities(String(rawValue)).replace(CONTROLS, "").toLowerCase();
  if (DANGEROUS_SCHEME.test(value)) return false;
  // A value that spells markup is data, not a tag, but the parsed model must
  // still not carry it: the parser's contract is a form, not a document.
  if (hasDangerousRemnant(decodeEntities(String(rawValue)))) return false;
  if (!URL_ATTRS.has(name)) return true;
  if (ANGLE.test(value)) return false;
  // A URL without a scheme (`#anchor`, `docs/page`, `//host/path`) is relative
  // to this page and cannot execute. Anything that does have a scheme must be
  // allowlisted — an unknown scheme (`javajavascript:`, `metadata:`) is not a
  // form control's URL, so it is refused rather than guessed at.
  const scheme = SCHEME.exec(value);
  return scheme === null || SAFE_SCHEMES.has(scheme[1]);
}

function scrubTag(tag) {
  if (/^<\s*\//.test(tag)) return tag;
  const head = /^<\s*[a-zA-Z][a-zA-Z0-9:_.-]*/.exec(tag);
  if (!head) return tag;
  const body = tag.slice(head[0].length);
  // Remove rejected attributes in place so every legitimate byte of the form
  // (tables, selects, `pre.mermaid`) reaches the parser unchanged.
  return head[0] + body.replace(
    SCRUB_ATTR,
    (whole, name, dq, sq, uq) =>
      safeAttribute(String(name).toLowerCase(), dq ?? sq ?? uq ?? "") ? whole : "",
  );
}

// The remaining body of an opened dangerous tag is content, not markup: a
// browser would not render it, and a form never needs it, so it is dropped
// through the first matching close tag — or to the end of the document.
function skipTagBody(lower, name, from) {
  const needle = `</${name}`;
  let index = lower.indexOf(needle, from);
  while (index !== -1) {
    const after = lower[index + needle.length];
    if (after === undefined || !TAG_NAME_CHAR.test(after)) return index;
    index = lower.indexOf(needle, index + needle.length);
  }
  return -1;
}

function sanitizeOnce(html) {
  const lower = html.toLowerCase();
  let out = "";
  let index = 0;
  while (index < html.length) {
    const open = html.indexOf("<", index);
    if (open === -1) {
      out += html.slice(index);
      break;
    }
    out += html.slice(index, open);
    if (html.startsWith("<!--", open)) {
      const close = html.indexOf("-->", open + 4);
      // An unterminated comment swallows everything after it.
      if (close === -1) break;
      index = close + 3;
      continue;
    }
    const tag = readTag(html, open);
    if (!tag) {
      // Ordinary text. If it still spells a dangerous tag the remnant check
      // after convergence refuses the whole document.
      out += html[open];
      index = open + 1;
      continue;
    }
    if (DANGEROUS_TAGS.has(tag.name)) {
      if (tag.closing) {
        index = tag.end;
        continue;
      }
      const close = skipTagBody(lower, tag.name, tag.end);
      index = close === -1 ? html.length : close;
      continue;
    }
    out += tag.closing ? html.slice(open, tag.end) : scrubTag(html.slice(open, tag.end));
    index = tag.end;
  }
  return out;
}

// Linear re-check over the settled document: any surviving `<` that names a
// dangerous tag (in any case, with any spacing) means the fixed point did not
// clean it, so the whole document is refused.
function hasDangerousRemnant(html) {
  let index = html.indexOf("<");
  while (index !== -1) {
    let cursor = index + 1;
    if (html[cursor] === "/") cursor += 1;
    while (cursor < html.length && SPACE.test(html[cursor])) cursor += 1;
    const nameStart = cursor;
    while (cursor < html.length && TAG_NAME_CHAR.test(html[cursor])) cursor += 1;
    if (DANGEROUS_TAGS.has(html.slice(nameStart, cursor).toLowerCase())) return true;
    index = html.indexOf("<", index + 1);
  }
  return false;
}

function sanitize(html) {
  let current = String(html);
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const next = sanitizeOnce(current);
    if (next === current) return hasDangerousRemnant(next) ? "" : next;
    current = next;
  }
  // Every pass above only deletes, so non-convergence means the document nests
  // past the cap. Drop it whole rather than hand a half-cleaned form to a caller.
  return "";
}

function parseAttrs(text) {
  const attrs = {};
  const pattern =
    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = pattern.exec(text))) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[name] = decodeEntities(value);
  }
  return attrs;
}

function has(attrs, name) {
  return Object.prototype.hasOwnProperty.call(attrs, name);
}

function contextsOf(html) {
  const contexts = [];
  for (const match of html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const text = stripTags(match[1]);
    if (text) contexts.push({ type: "paragraph", text });
  }
  for (const match of html.matchAll(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi)) {
    const items = Array.from(match[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi), (item) =>
      stripTags(item[1]),
    ).filter(Boolean);
    if (items.length) contexts.push({ type: "list", items });
  }
  for (const match of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows = Array.from(match[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), (row) =>
      Array.from(row[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi), (cell) =>
        stripTags(cell[1]),
      ),
    ).filter((row) => row.length > 0);
    if (rows.length) contexts.push({ type: "table", rows });
  }
  for (const match of html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)) {
    const text = redactSchemes(sanitize(decodeEntities(match[1]).replace(/<[^>]*>/g, ""))).trim();
    if (text) contexts.push({ type: "pre", text });
  }
  return contexts;
}

function labelAfter(html, tagEnd, tagStart) {
  const close = html.indexOf("</label>", tagEnd);
  if (close !== -1) {
    const after = stripTags(html.slice(tagEnd, close));
    if (after) return after;
  }
  const open = html.lastIndexOf("<label", tagStart);
  if (open !== -1) {
    const before = stripTags(html.slice(open, tagStart).replace(/<[^>]*>/, ""));
    if (before) return before;
  }
  return "";
}

function ensureField(fields, name) {
  let field = fields.get(name);
  if (!field) {
    field = {
      name,
      type: "text",
      label: name,
      question: name,
      required: false,
      options: [],
      allowOther: false,
    };
    fields.set(name, field);
  }
  return field;
}

function addOption(field, value, label, checked) {
  field.options.push({ value, label: label || value });
  if (checked) {
    if (field.type === "checkbox") {
      field.value = Array.isArray(field.value) ? [...field.value, value] : [value];
    } else {
      field.value = value;
    }
  }
}

function parseFields(html) {
  const fields = new Map();
  const order = [];

  for (const match of html.matchAll(/<input\b([^>]*)\/?>/gi)) {
    const attrs = parseAttrs(match[1]);
    const name = attrs.name;
    if (!name) continue;
    const type = (attrs.type || "text").toLowerCase();
    const tagStart = match.index ?? 0;
    const tagEnd = tagStart + match[0].length;
    const label = labelAfter(html, tagEnd, tagStart);
    const checked = has(attrs, "checked");

    if (type === "radio" || type === "checkbox") {
      let field = fields.get(name);
      if (!field) {
        field = ensureField(fields, name);
        field.type = type;
        order.push(name);
      }
      addOption(field, attrs.value ?? "", label, checked);
      continue;
    }

    let field = fields.get(name);
    if (!field) {
      field = ensureField(fields, name);
      order.push(name);
    }
    field.type = type === "text" || type === "number" || type === "date" || type === "email" ||
      type === "url" || type === "hidden"
      ? type
      : "text";
    field.label = label || name;
    field.question = label || name;
    field.required = has(attrs, "required");
    field.placeholder = attrs.placeholder;
    field.min = attrs.min;
    field.max = attrs.max;
    field.minlength = attrs.minlength;
    field.maxlength = attrs.maxlength;
    field.pattern = attrs.pattern;
    if (attrs.value !== undefined) field.value = attrs.value;
    if (type === "hidden") field.hidden = true;
  }

  for (const match of html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) {
    const attrs = parseAttrs(match[1]);
    const name = attrs.name;
    if (!name) continue;
    const field = ensureField(fields, name);
    field.type = "select";
    field.multiple = has(attrs, "multiple");
    field.label = name;
    field.question = name;
    field.options = [];
    field.value = field.multiple ? [] : undefined;
    for (const option of match[2].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
      const optionAttrs = parseAttrs(option[1]);
      const value = optionAttrs.value ?? stripTags(option[2]);
      const label = stripTags(option[2]) || value;
      field.options.push({ value, label });
      if (has(optionAttrs, "selected")) {
        if (field.multiple) field.value.push(value);
        else field.value = value;
      }
    }
    if (!order.includes(name)) order.push(name);
  }

  for (const match of html.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const attrs = parseAttrs(match[1]);
    const name = attrs.name;
    if (!name) continue;
    const field = ensureField(fields, name);
    field.type = "textarea";
    field.label = name;
    field.question = name;
    field.required = has(attrs, "required");
    field.placeholder = attrs.placeholder;
    field.value = redactSchemes(sanitize(decodeEntities(match[2]))).trim();
    if (!order.includes(name)) order.push(name);
  }

  for (const field of fields.values()) {
    if (field.type === "radio" || field.type === "checkbox") {
      const hasOther = field.options.some(
        (option) => option.label.toLowerCase() === "other" || option.value.toLowerCase() === "other",
      );
      field.allowOther = field.options.length > 1 && !hasOther;
    }
  }

  return { fields: order.map((name) => fields.get(name)), byName: fields };
}

export function parseAskHtmlForm(html) {
  const clean = sanitize(html);
  const { fields, byName } = parseFields(clean);
  return {
    contexts: contextsOf(clean),
    fields,
    byName,
  };
}

export function buildDefaultFormData(parsedForm) {
  const data = {};
  for (const field of parsedForm.fields) {
    if (field.value === undefined) continue;
    if (Array.isArray(field.value)) data[field.name] = [...field.value];
    else data[field.name] = field.value;
  }
  return data;
}

function errorFor(field, value) {
  if (field.type === "hidden") return undefined;
  if (value === undefined || value === null) {
    return field.required ? "Required" : undefined;
  }

  if (field.type === "checkbox") {
    const values = Array.isArray(value) ? value : [value];
    const allowed = new Set(field.options.map((option) => option.value));
    for (const entry of values) {
      if (entry === "" || entry === undefined) continue;
      if (!allowed.has(entry) && !field.allowOther) return "Choose a listed option";
    }
    return undefined;
  }

  if (field.type === "radio") {
    if (value === "") return field.required ? "Required" : undefined;
    const allowed = new Set(field.options.map((option) => option.value));
    if (!allowed.has(value) && !field.allowOther) return "Choose a listed option";
    return undefined;
  }

  if (field.type === "select") {
    const allowed = new Set(field.options.map((option) => option.value));
    if (field.multiple) {
      const values = Array.isArray(value) ? value : [value];
      for (const entry of values) if (!allowed.has(entry)) return "Choose a listed option";
      return undefined;
    }
    if (!allowed.has(value)) return "Choose a listed option";
    return undefined;
  }

  const text = String(value);
  if (text.trim() === "") return field.required ? "Required" : undefined;
  if (field.type === "number") {
    const number = Number(text);
    if (!Number.isFinite(number)) return "Enter a number";
    if (field.min !== undefined && number < Number(field.min)) return `Minimum is ${field.min}`;
    if (field.max !== undefined && number > Number(field.max)) return `Maximum is ${field.max}`;
  }
  if (field.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
    return "Enter a valid email";
  }
  if (field.type === "url") {
    try {
      const url = new URL(text);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "Enter an http(s) URL";
    } catch {
      return "Enter a valid URL";
    }
  }
  if (field.minlength && text.length < Number(field.minlength)) {
    return `At least ${field.minlength} characters`;
  }
  if (field.maxlength && text.length > Number(field.maxlength)) {
    return `At most ${field.maxlength} characters`;
  }
  if (field.pattern) {
    try {
      if (!new RegExp(`^(?:${field.pattern})$`).test(text)) return "Does not match the pattern";
    } catch {
      // An invalid pattern is ignored, as omp does.
    }
  }
  return undefined;
}

export function validateFormSubmission(parsedForm, data) {
  const errors = {};
  const normalized = { ...data };

  for (const key of Object.keys(data)) {
    if (!parsedForm.byName.has(key)) errors[key] = "Unknown field";
  }

  const hiddenValues = new Set(
    parsedForm.fields.filter((field) => field.type === "hidden").map((field) => field.value),
  );

  for (const field of parsedForm.fields) {
    if (!Object.prototype.hasOwnProperty.call(data, field.name)) {
      if (field.required && field.type !== "hidden") errors[field.name] = "Required";
      continue;
    }
    let value = data[field.name];
    if (field.type === "checkbox" && Array.isArray(value)) {
      value = value.filter((entry) => !hiddenValues.has(entry));
      value = Array.from(new Set(value));
      normalized[field.name] = value;
    }
    const error = errorFor(field, value);
    if (error) errors[field.name] = error;
  }

  return { ok: Object.keys(errors).length === 0, normalized, errors };
}


