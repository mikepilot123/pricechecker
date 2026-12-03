/* Sorin predictive autocomplete — the logic, with no storage and no network.
   Everything here is ordinary code (pattern rules, word counting, a prefix
   tree): no AI model and no API is ever called, so none of it uses tokens.

   - redact()            removes card numbers, passwords and one-time codes
   - tagFor()            the business/project a request belongs to, by keyword
   - learn()             the end-of-day pass: groups similar requests (Jaccard
                         word overlap), turns each group into a template with
                         [placeholders], scores it (recency decay + habits) and
                         drops what hasn't been used in 30 days unless pinned
   - Predictor           templates in a trie; suggest() completes what's typed
   - *Markdown()         task-log.md / templates.md, and reading templates.md back

   Loaded as a plain script in the browser (window.RPC_PREDICT_CORE) and with
   node:vm in the tests. */
(function (root) {
  "use strict";

  const DAY = 86400000;
  const DEFAULTS = {
    threshold: 0.5,       // Jaccard word overlap needed to group two requests
    halfLifeDays: 14,     // a use counts half as much after this many days
    pruneDays: 30,        // unpinned templates unused this long are removed
    windowDays: 90,       // how far back the learning pass reads the log
    minGroup: 2,          // a request must recur to become a template
  };
  const PH = /\[([^\][\n]{1,30})\]/g; // a placeholder: [name], [product]…

  // ---- Sensitive data (pattern rules, before anything is saved) ------------------
  function luhn(digits) {
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i]);
      if (i % 2) { d *= 2; if (d > 9) d -= 9; }
      sum += d;
    }
    return sum % 10 === 0;
  }
  function redact(text) {
    let s = String(text || "");
    // Card numbers: 13–19 digits (spaces/dashes allowed) that pass the card checksum.
    s = s.replace(/\b(?:\d[ -]?){12,18}\d\b/g, (m) => (luhn(m.replace(/\D/g, "")) ? "[card number]" : m));
    // Security codes on cards.
    s = s.replace(/\b(cvv2?|cvc|security code)\b(\s*(?:is|:|=|-)?\s*)\d{3,4}\b/gi, "$1$2[hidden]");
    // Passwords / passcodes: whatever word follows.
    s = s.replace(/\b(password|passcode|passwd|pwd|pw|login)\b(\s*(?:is|:|=|-)?\s*)(?!\[hidden\])\S+/gi, "$1$2[hidden]");
    // PINs and one-time / verification codes: the number that follows.
    s = s.replace(/\b(pin|otp|one[- ]time (?:code|password|pin)|verification code|security code|2fa code|auth(?:entication)? code|code)\b(\s*(?:is|:|=|-|number)?\s*)(\d[\d -]{2,9}\d)\b/gi, "$1$2[hidden]");
    return s;
  }

  // ---- Business / project tags -----------------------------------------------------
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** tags: [{ name, keywords: [..] }] → the first tag whose name or a keyword appears. */
  function tagFor(text, tags) {
    const t = String(text || "");
    for (const tag of tags || []) {
      const words = [tag.name, ...(tag.keywords || [])].map((w) => String(w || "").trim()).filter(Boolean);
      if (words.some((w) => new RegExp(`(^|[^\\w])${escapeRe(w)}($|[^\\w])`, "i").test(t))) return tag.name;
    }
    return "";
  }

  // ---- Words -------------------------------------------------------------------------
  const tokens = (text) => String(text || "").trim().split(/\s+/).filter(Boolean);
  const norm = (word) => String(word).toLowerCase().replace(/^[^\w@#$[]+|[^\w\]]+$/g, "");
  const wordSet = (text) => new Set(tokens(text).map(norm).filter(Boolean));
  function jaccard(a, b) {
    if (!a.size && !b.size) return 1;
    let inter = 0;
    for (const w of a) if (b.has(w)) inter++;
    return inter / (a.size + b.size - inter);
  }
  /** Edit distance between two strings (for near-identical requests). */
  function editDistance(a, b) {
    const m = a.length, n = b.length;
    if (!m || !n) return m || n;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
      const cur = [i];
      for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[n];
  }
  /** How alike two requests are, 0–1: word overlap, or near-identical spelling. */
  function similarity(a, b) {
    const j = jaccard(wordSet(a), wordSet(b));
    if (j >= 0.999) return j;
    const x = String(a).toLowerCase(), y = String(b).toLowerCase();
    if (Math.abs(x.length - y.length) > 12 || x.length > 160) return j;
    return Math.max(j, 1 - editDistance(x, y) / Math.max(x.length, y.length));
  }

  // Longest common subsequence of two word lists (by normalised word); returns the
  // indexes in `a` that are part of it.
  function lcsIndexes(a, b) {
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = norm(a[i]) === norm(b[j]) && norm(a[i]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
    const keep = new Set();
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (norm(a[i]) === norm(b[j]) && norm(a[i])) { keep.add(i); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
      else j++;
    }
    return keep;
  }

  // What to call a placeholder, from the words that filled it.
  function placeholderName(values) {
    const all = values.filter(Boolean);
    const every = (re) => all.length && all.every((v) => re.test(v));
    if (every(/^\$?(?:tt\$)?\d[\d,]*(?:\.\d+)?$/i)) return "amount";
    if (every(/^(\d{1,2}(:\d{2})?\s*(am|pm)?|noon|midnight)$/i)) return "time";
    if (every(/^(today|tomorrow|tonight|yesterday|mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?|\d{4}-\d{2}-\d{2})$/i)) return "date";
    if (every(/^#?T[A-Z0-9]{6,}$/)) return "repair";
    if (every(/^INV-?\d+$/i)) return "invoice";
    if (every(/^@?[A-Z][\w'’-]*( [A-Z][\w'’-]*){0,3}$/)) return "name";
    if (every(/^(iphone|ipad|samsung|galaxy|pixel|macbook|nintendo|switch|ps\d|xbox|huawei|motorola|moto|redmi|xiaomi|oppo|tecno|infinix|apple watch)\b/i)) return "device";
    return "details";
  }

  /**
   * A template from a group of requests (newest first): the words every request
   * shares stay, and each run of words that differs becomes one [placeholder].
   * Returns null when too little is shared to be useful.
   */
  function buildTemplate(texts) {
    const lists = texts.map(tokens).filter((l) => l.length);
    if (!lists.length) return null;
    const base = lists[0];
    let keep = new Set(base.map((_, i) => i));
    for (const other of lists.slice(1)) {
      const common = lcsIndexes(base, other);
      keep = new Set([...keep].filter((i) => common.has(i)));
    }
    if (keep.size < Math.min(2, base.length) || keep.size / base.length < 0.4) return null;
    // Rebuild from the newest request: shared words as written, gaps as placeholders.
    const parts = [];
    let gap = [];
    const gapValues = (startIdx, endIdx) => {
      // The words each request has between the shared words around this gap.
      const before = startIdx > 0 ? norm(base[startIdx - 1]) : null;
      const after = endIdx < base.length ? norm(base[endIdx]) : null;
      return lists.map((l) => {
        const n = l.map(norm);
        let s = before == null ? 0 : n.indexOf(before) + 1;
        let e = after == null ? l.length : n.indexOf(after, s);
        if (s < 0 || e < 0 || e < s) return "";
        return l.slice(s, e).join(" ").replace(/[.,!?;:]+$/, "");
      });
    };
    let gapStart = -1;
    const flush = (endIdx) => {
      if (!gap.length) return;
      parts.push(`[${placeholderName(gapValues(gapStart, endIdx))}]`);
      gap = [];
    };
    base.forEach((word, i) => {
      if (keep.has(i)) { flush(i); parts.push(word); }
      else { if (!gap.length) gapStart = i; gap.push(word); }
    });
    flush(base.length);
    // The same placeholder name twice gets numbered: [name], [name 2].
    const seen = {};
    const text = parts.join(" ").replace(PH, (m, name) => { seen[name] = (seen[name] || 0) + 1; return seen[name] > 1 ? `[${name} ${seen[name]}]` : m; });
    return text;
  }

  // ---- Templates: parsing and matching ------------------------------------------------
  /** "Remind [name] at [time]" → [{fixed:"Remind "}, {ph:"name"}, {fixed:" at "}, {ph:"time"}]. */
  function segments(text) {
    const out = [];
    let last = 0;
    String(text).replace(PH, (m, name, at) => {
      if (at > last) out.push({ fixed: text.slice(last, at) });
      out.push({ ph: name });
      last = at + m.length;
      return m;
    });
    if (last < text.length) out.push({ fixed: text.slice(last) });
    return out;
  }
  const keyOf = (text) => segments(text).map((s) => (s.ph ? "[]" : s.fixed.toLowerCase().replace(/\s+/g, " ").trim())).filter(Boolean).join(" ");
  const fixedWords = (text) => segments(text).filter((s) => s.fixed).flatMap((s) => tokens(s.fixed).map(norm)).filter(Boolean);

  /** Does a whole request fit this template (placeholders standing for any words)? */
  function fullMatch(template, text) {
    const re = segments(template).map((s) => (s.ph ? "(.+?)" : escapeRe(s.fixed.trim()).replace(/\s+/g, "\\s+"))).join("\\s*");
    return new RegExp(`^\\s*${re}\\s*[.!?]?\\s*$`, "i").test(String(text || ""));
  }

  /**
   * What's typed so far against a template, placeholders included: if `typed`
   * could be the start of this template, returns the text that completes it
   * (the template's own wording after what's typed); otherwise null.
   */
  function completeFrom(template, typed) {
    const segs = segments(template);
    const t = String(typed);
    const lower = t.toLowerCase();
    let pos = 0;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.fixed != null) {
        const f = seg.fixed;
        // Spaces are loose: "remind  kobe" still matches "Remind [name]".
        let k = 0;
        while (k < f.length && pos < t.length) {
          if (/\s/.test(f[k]) && /\s/.test(t[pos])) { while (k < f.length && /\s/.test(f[k])) k++; while (pos < t.length && /\s/.test(t[pos])) pos++; continue; }
          if (f[k].toLowerCase() !== lower[pos]) return null;
          k++; pos++;
        }
        if (pos >= t.length) return f.slice(k) + segs.slice(i + 1).map((s) => (s.ph ? `[${s.ph}]` : s.fixed)).join("");
      } else {
        // A placeholder: what's typed up to the next fixed words fills it.
        const next = segs[i + 1];
        if (!next) return pos < t.length ? "" : `[${seg.ph}]`;
        const anchor = next.fixed.trim().toLowerCase();
        const head = anchor.split(/\s+/)[0];
        const found = anchor ? lower.indexOf(" " + head, pos) : -1;
        if (found < 0) {
          // Still typing the placeholder's value (or not started it).
          if (pos >= t.length) return `[${seg.ph}]` + segs.slice(i + 1).map((s) => (s.ph ? `[${s.ph}]` : s.fixed)).join("");
          return segs.slice(i + 1).map((s) => (s.ph ? `[${s.ph}]` : s.fixed)).join("");
        }
        if (found === pos) return null; // nothing filled the placeholder
        pos = found;
      }
    }
    return pos >= t.length ? "" : null;
  }

  // ---- Scoring -------------------------------------------------------------------------
  const decay = (ageDays, halfLife) => Math.pow(0.5, Math.max(0, ageDays) / halfLife);
  /** How well a template fits right now: its decayed use score, boosted by habit. */
  function timeBoost(tpl, now) {
    const h = now.getHours(), d = now.getDay();
    const hours = tpl.hours || [], dows = tpl.dows || [];
    const totalH = hours.reduce((a, b) => a + b, 0) || 1;
    const totalD = dows.reduce((a, b) => a + b, 0) || 1;
    const nearHour = (hours[h] || 0) + 0.5 * ((hours[(h + 23) % 24] || 0) + (hours[(h + 1) % 24] || 0));
    return 1 + 3 * (nearHour / totalH) + 1.5 * ((dows[d] || 0) / totalD);
  }
  const rank = (tpl, now) => ((tpl.score || 0) + (tpl.pinned ? 1 : 0)) * timeBoost(tpl, now);

  /**
   * The end-of-day pass. entries: [{ ts, text, templateId? }]; templates: the
   * current ones (user-pinned or edited ones are kept). Returns the new list.
   */
  function learn({ entries, templates = [], now = new Date(), options = {} }) {
    const o = { ...DEFAULTS, ...options };
    const since = now.getTime() - o.windowDays * DAY;
    const recent = entries.filter((e) => e.ts >= since && String(e.text || "").trim()).sort((a, b) => b.ts - a.ts);

    // 1. Group similar requests (greedy, newest first).
    const groups = [];
    for (const e of recent) {
      let best = null, bestSim = 0;
      for (const g of groups) {
        const sim = Math.max(...g.members.slice(0, 5).map((m) => similarity(m.text, e.text)));
        if (sim > bestSim) { bestSim = sim; best = g; }
      }
      if (best && bestSim >= o.threshold) best.members.push(e);
      else groups.push({ members: [e] });
    }

    // 2. A template from each group that recurs.
    // A template is recognised by the wording it was learned from, so one the
    // person has since edited is updated, not learned a second time.
    const origin = (t) => t.learnedText || t.text;
    const byKey = new Map(templates.map((t) => [keyOf(origin(t)), t]));
    const learned = [];
    for (const g of groups) {
      if (g.members.length < o.minGroup) continue;
      const text = buildTemplate(g.members.map((m) => m.text));
      if (!text) continue;
      const key = keyOf(text);
      const existing = byKey.get(key) || templates.find((t) => jaccard(new Set(fixedWords(origin(t))), new Set(fixedWords(text))) >= 0.8);
      if (learned.some((t) => existing && t.id === existing.id)) continue;
      learned.push(existing ? { ...existing, text: existing.edited ? existing.text : text, learnedText: text } : { id: newId(), text, learnedText: text, pinned: false, edited: false, createdAt: now.getTime() });
    }
    const all = new Map();
    for (const t of [...templates, ...learned]) all.set(t.id, { ...(all.get(t.id) || {}), ...t });

    // 3. Score each: every logged request that fits it (or was sent from it) counts.
    const out = [];
    for (const t of all.values()) {
      const uses = recent.filter((e) => e.templateId === t.id || fullMatch(t.text, e.text));
      const hours = new Array(24).fill(0), dows = new Array(7).fill(0);
      let score = 0, lastUsed = t.lastUsed || 0;
      for (const u of uses) {
        const d = new Date(u.ts);
        hours[d.getHours()]++; dows[d.getDay()]++;
        score += decay((now.getTime() - u.ts) / DAY, o.halfLifeDays);
        if (u.ts > lastUsed) lastUsed = u.ts;
      }
      const tpl = { ...t, uses: uses.length, score: Math.round(score * 1000) / 1000, hours, dows, lastUsed, updatedAt: now.getTime(), keywords: fixedWords(t.text) };
      // 4. Unused for 30 days and not pinned: gone.
      if (!tpl.pinned && (!lastUsed || now.getTime() - lastUsed > o.pruneDays * DAY)) continue;
      out.push(tpl);
    }
    return out.sort((a, b) => b.score - a.score);
  }

  let idSeq = 0;
  const newId = () => "T" + Date.now().toString(36) + (idSeq++).toString(36) + Math.random().toString(36).slice(2, 5);

  // ---- Suggestions while typing -------------------------------------------------------------
  /** Templates in a trie keyed on their opening words (to the first placeholder), lowercase. */
  class Predictor {
    constructor(templates = []) { this.load(templates); }
    load(templates) {
      this.templates = templates.filter((t) => t && t.text);
      this.root = { c: Object.create(null), here: [], below: [] };
      for (const t of this.templates) {
        const first = (segments(t.text)[0]?.fixed || "").toLowerCase().replace(/\s+/g, " ");
        let node = this.root;
        node.below.push(t);
        for (const ch of first) {
          node = node.c[ch] || (node.c[ch] = { c: Object.create(null), here: [], below: [] });
          node.below.push(t);
        }
        node.here.push(t);
      }
    }
    /**
     * Up to `limit` suggestions for what's typed: "complete" ones continue the
     * text (ghost text), "replace" ones are templates whose words match.
     */
    suggest(typed, { now = new Date(), limit = 3 } = {}) {
      const t = String(typed || "");
      const q = t.toLowerCase().replace(/\s+/g, " ").replace(/^\s+/, "");
      if (q.trim().length < 2) return [];
      // Trie: templates whose opening starts with what's typed, or whose opening
      // is already fully typed (the rest goes through the placeholder matcher).
      const cands = new Set();
      let node = this.root;
      for (const ch of q) {
        for (const x of node.here) cands.add(x);
        node = node.c[ch];
        if (!node) break;
      }
      if (node) for (const x of node.below) cands.add(x);
      const out = [];
      for (const tpl of cands) {
        const rest = completeFrom(tpl.text, t.replace(/^\s+/, ""));
        if (rest) out.push({ template: tpl, mode: "complete", ghost: rest, full: t + rest, rank: rank(tpl, now) * 2 });
      }
      // Keywords: every typed word (the last as a prefix) is one of the template's words.
      const words = q.trim().split(" ").map(norm).filter(Boolean);
      if (words.length && q.trim().length >= 3) {
        const done = new Set(out.map((s) => s.template.id));
        for (const tpl of this.templates) {
          if (done.has(tpl.id)) continue;
          const kw = tpl.keywords || fixedWords(tpl.text);
          const ok = words.every((w, i) => (i === words.length - 1 ? kw.some((k) => k.startsWith(w)) : kw.includes(w)));
          if (ok) out.push({ template: tpl, mode: "replace", ghost: "", full: tpl.text, rank: rank(tpl, now) });
        }
      }
      return out.sort((a, b) => b.rank - a.rank).slice(0, limit);
    }
    /** For an empty box: what's usually asked at this hour and on this day. */
    forNow({ now = new Date(), limit = 3 } = {}) {
      return [...this.templates].sort((a, b) => rank(b, now) - rank(a, now)).slice(0, limit);
    }
  }

  // ---- Markdown copies -----------------------------------------------------------------------
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const stamp = (ts) => { const d = new Date(ts); const p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
  function logToMarkdown(entries) {
    const lines = ["# Sorin task log", "", "Every request sent to Sorin on this device (sensitive details removed). Built on this device — no AI involved.", "", "| When | Day | Tag | Request |", "|---|---|---|---|"];
    for (const e of [...entries].sort((a, b) => b.ts - a.ts)) {
      lines.push(`| ${stamp(e.ts)} | ${DAYS[e.dow ?? new Date(e.ts).getDay()]} ${String(e.hour ?? new Date(e.ts).getHours()).padStart(2, "0")}h | ${e.tag || ""} | ${String(e.text).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
    }
    return lines.join("\n") + "\n";
  }
  function templatesToMarkdown(templates) {
    const line = (t) => `- ${t.pinned ? "📌 " : ""}${t.text.replace(/\n/g, " ")}  <!-- id:${t.id} uses:${t.uses || 0} score:${(t.score || 0).toFixed(2)} -->`;
    const pinned = templates.filter((t) => t.pinned), rest = templates.filter((t) => !t.pinned);
    return [
      "# Sorin templates",
      "",
      "One template per line. Edit the text, put 📌 at the start to pin one (pinned ones are never removed), delete a line to remove it, or add a new line. [Words in brackets] are placeholders: Tab jumps between them. Then import this file in Sorin → Autocomplete.",
      "",
      "## Pinned", "", ...(pinned.length ? pinned.map(line) : ["_None yet._"]),
      "", "## Learned", "", ...(rest.length ? rest.map(line) : ["_None yet._"]),
      "",
    ].join("\n");
  }
  /** templates.md back into [{ id?, text, pinned }]; other lines are ignored. */
  function parseTemplatesMarkdown(md) {
    const out = [];
    for (const raw of String(md || "").split(/\r?\n/)) {
      const m = /^\s*[-*]\s+(.*)$/.exec(raw);
      if (!m) continue;
      let text = m[1];
      const id = /<!--[^>]*\bid:([\w-]+)[^>]*-->/.exec(text)?.[1] || "";
      text = text.replace(/<!--.*?-->/g, "").trim();
      const pinned = /^(📌|\[pin\])\s*/i.test(text);
      text = text.replace(/^(📌|\[pin\])\s*/i, "").trim();
      if (!text || /^_.*_$/.test(text)) continue;
      out.push({ id, text: text.slice(0, 400), pinned });
    }
    return out;
  }

  const api = { DEFAULTS, redact, tagFor, tokens, norm, jaccard, editDistance, similarity, buildTemplate, segments, keyOf, fullMatch, completeFrom, timeBoost, rank, learn, Predictor, logToMarkdown, templatesToMarkdown, parseTemplatesMarkdown, newId };
  root.RPC_PREDICT_CORE = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
