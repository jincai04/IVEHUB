// IVEZONE AI — local-first personal intelligence module (Phase 3: Gemini).
// Pure logic, no DOM. UI lives in portal.html; storage via IVEDB (gdrive.js).
// Fully usable offline: the Intelligence Router answers deterministic requests
// with the Script Engine + IVEDB queries. AI providers are OPTIONAL — the Gemini
// provider calls the IVE backend proxy, never holding an API key here.
//
//   IVEAI.ai()                    -> ai section of IVEDB data (mutate + IVEDB.save())
//   IVEAI.md(text)                -> safe markdown-lite -> HTML
//   IVEAI.scripts                 -> evalExpr(expr), run(name, args), list()
//   IVEAI.router.handle(text, {history}) -> Promise<{reply, via, data}> (saves usage counters)
//   IVEAI.memories                -> add/update/remove/get/search/timeline/categories/...
//   IVEAI.captures                -> add/detectType/list/setProcessed/remove/promote/TYPES
//   IVEAI.chat                    -> create/list/get/rename/remove/ask/regenerate/autoTitle
//   IVEAI.providers               -> register/get/active/list/probe/status (Gemini proxy client)
window.IVEAI = (function () {
  'use strict';

  const VERSION = '2.1.0';
  const CHAT_MAX_MESSAGES = 200; // per conversation, keeps the Drive JSON compact

  /** @typedef {'profile'|'preferences'|'projects'|'episodic'|'knowledge'|'decisions'} MemCategory */
  /** @typedef {'idea'|'task'|'note'|'reminder'|'update'|'thought'} CaptureType */
  const CATEGORIES = ['profile', 'preferences', 'projects', 'episodic', 'knowledge', 'decisions'];
  const CAPTURE_TYPES = ['idea', 'task', 'note', 'reminder', 'update', 'thought'];

  function db() {
    if (!window.IVEDB) throw new Error('IVEDB not loaded — load gdrive.js before ai.js');
    return window.IVEDB.data();
  }
  function aiData() {
    const d = db();
    if (!d.ai) d.ai = { conversations: [], memories: [], captures: [], docs: [], settings: { provider: '', contextMessages: 12 }, usage: { aiCalls: 0, localAnswers: 0 } };
    return d.ai;
  }
  function save() { window.IVEDB.save(); }
  function uid() { return window.IVEDB.uid(); }

  /* ================================================================
   * markdown-lite renderer (escaped HTML out; http(s) links only)
   * ================================================================ */
  function md(src) {
    if (src == null) return '';
    let s = String(src).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const blocks = [];
    s = s.replace(/```([\s\S]*?)```/g, (_, code) => { blocks.push('<pre><code>' + code.replace(/^\n/, '') + '</code></pre>'); return '\u0000' + (blocks.length - 1) + '\u0000'; });
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    s = s.replace(/(^|[\s(>])\*([^*\n]+)\*/g, '$1<i>$2</i>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    const lines = s.split('\n');
    let out = '', inUl = false, inOl = false;
    const closeLists = () => { if (inUl) { out += '</ul>'; inUl = false; } if (inOl) { out += '</ol>'; inOl = false; } };
    for (const ln of lines) {
      const ul = ln.match(/^\s*[-*]\s+(.*)$/);
      const ol = ln.match(/^\s*\d+[.)]\s+(.*)$/);
      if (ul) { if (!inUl) { closeLists(); out += '<ul>'; inUl = true; } out += '<li>' + ul[1] + '</li>'; }
      else if (ol) { if (!inOl) { closeLists(); out += '<ol>'; inOl = true; } out += '<li>' + ol[1] + '</li>'; }
      else { closeLists(); if (ln.trim()) out += '<div>' + ln + '</div>'; }
    }
    closeLists();
    return out.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[+i]);
  }

  /* ================================================================
   * helpers
   * ================================================================ */
  function num(s) { return parseFloat(String(s).replace(/,/g, '')); }
  function fmtNum(n) {
    if (!isFinite(n)) return String(n);
    if (Math.abs(n) >= 1e15 || (Math.abs(n) < 1e-6 && n !== 0)) return n.toExponential(6);
    return String(+(n.toFixed(10)));
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function normText(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim(); }
  function parseDateStr(s) {
    const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    return (d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3]) ? d : null;
  }
  function dayStr(ts) { const n = new Date(ts); return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0'); }
  function fmtDateLong(ts) { return new Date(ts).toLocaleDateString('en-MY', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }); }
  function ago(ts) { const s = (Date.now() - ts) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago'; return Math.floor(s / 86400) + 'd ago'; }
  function clip(s, n) { s = String(s || '').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

  /* ================================================================
   * SCRIPT ENGINE — deterministic, no AI
   * ================================================================ */

  /** Safe arithmetic evaluator (recursive descent; no eval/Function). */
  function evalExpr(input) {
    const s = String(input).replace(/\s+/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/,(\d{3})/g, '$1');
    if (!s) throw new Error('Empty expression');
    const tokens = [];
    let i = 0;
    const isD = c => c >= '0' && c <= '9';
    while (i < s.length) {
      const c = s[i];
      if (isD(c) || c === '.') {
        let j = i;
        while (j < s.length && (isD(s[j]) || s[j] === '.')) j++;
        const v = parseFloat(s.slice(i, j));
        if (isNaN(v)) throw new Error('Invalid number "' + s.slice(i, j) + '"');
        tokens.push({ t: 'num', v });
        i = j;
        continue;
      }
      if ('+-*/%^()'.indexOf(c) >= 0) { tokens.push({ t: c }); i++; continue; }
      throw new Error('Unexpected character "' + c + '"');
    }
    let pos = 0;
    const peek = () => tokens[pos];
    function expr() {
      let v = term();
      while (peek() && (peek().t === '+' || peek().t === '-')) { const op = tokens[pos++].t; const r = term(); v = op === '+' ? v + r : v - r; }
      return v;
    }
    function term() {
      let v = power();
      while (peek() && (peek().t === '*' || peek().t === '/' || peek().t === '%')) {
        const op = tokens[pos++].t, r = power();
        if (r === 0 && (op === '/' || op === '%')) throw new Error('Division by zero');
        v = op === '*' ? v * r : op === '/' ? v / r : v % r;
      }
      return v;
    }
    function power() {
      const base = unary();
      if (peek() && peek().t === '^') { pos++; return Math.pow(base, power()); }
      return base;
    }
    function unary() {
      if (peek() && peek().t === '-') { pos++; return -unary(); }
      if (peek() && peek().t === '+') { pos++; return unary(); }
      return primary();
    }
    function primary() {
      const tk = peek();
      if (!tk) throw new Error('Unexpected end of expression');
      if (tk.t === 'num') { pos++; return tk.v; }
      if (tk.t === '(') { pos++; const v = expr(); if (!peek() || peek().t !== ')') throw new Error('Missing closing parenthesis'); pos++; return v; }
      throw new Error('Unexpected token "' + tk.t + '"');
    }
    const v = expr();
    if (pos !== tokens.length) throw new Error('Unexpected token "' + tokens[pos].t + '"');
    if (!isFinite(v)) throw new Error('Result is not a finite number');
    return v;
  }

  function wordStats(text) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const chars = String(text || '').replace(/\s/g, '').length;
    const sentences = String(text || '').split(/[.!?]+\s*/).filter(x => x.trim()).length;
    return { words: words.length, chars, sentences, readingMin: Math.max(1, Math.ceil(words.length / 200)) };
  }

  /** Named scripts (callable directly or via the router). */
  const SCRIPTS = {
    calc: {
      title: 'Calculator', desc: 'Arithmetic: + - * / % ^ ( )',
      run(args) {
        const v = evalExpr(args.expr);
        return { ok: true, data: { value: v }, reply: '**' + fmtNum(v) + '**' };
      }
    },
    percentOf: {
      title: 'Percentage of', desc: 'X% of Y',
      run(args) {
        const r = args.a / 100 * args.b;
        return { ok: true, data: { value: r }, reply: '**' + fmtNum(args.a) + '% of ' + fmtNum(args.b) + ' = ' + fmtNum(r) + '**' };
      }
    },
    percentIs: {
      title: 'What percent', desc: 'X is what percent of Y',
      run(args) {
        if (args.b === 0) throw new Error('Cannot divide by zero');
        const r = args.a / args.b * 100;
        return { ok: true, data: { value: r }, reply: '**' + fmtNum(args.a) + ' is ' + fmtNum(+r.toFixed(2)) + '% of ' + fmtNum(args.b) + '**' };
      }
    },
    percentChange: {
      title: 'Percent change', desc: 'change from X to Y',
      run(args) {
        if (args.a === 0) throw new Error('Cannot compute change from zero');
        const r = (args.b - args.a) / Math.abs(args.a) * 100;
        const sign = r > 0 ? '+' : '';
        return { ok: true, data: { value: r }, reply: '**' + sign + fmtNum(+r.toFixed(2)) + '%** change from ' + fmtNum(args.a) + ' to ' + fmtNum(args.b) + ' (Δ ' + (r > 0 ? '+' : '') + fmtNum(+(args.b - args.a).toFixed(10)) + ')' };
      }
    },
    daysUntil: {
      title: 'Days until', desc: 'days until YYYY-MM-DD',
      run(args) {
        const target = parseDateStr(args.date);
        if (!target) throw new Error('Use the date format YYYY-MM-DD');
        const days = Math.ceil((target - new Date().setHours(0, 0, 0, 0)) / 86400000);
        return { ok: true, data: { days }, reply: days === 0 ? '**' + args.date + ' is today**' : '**' + Math.abs(days) + ' days ' + (days > 0 ? 'until' : 'since') + ' ' + fmtDateLong(target.getTime()) + '**' };
      }
    },
    daysSince: {
      title: 'Days since', desc: 'days since YYYY-MM-DD',
      run(args) {
        const past = parseDateStr(args.date);
        if (!past) throw new Error('Use the date format YYYY-MM-DD');
        const days = Math.floor((new Date().setHours(0, 0, 0, 0) - past) / 86400000);
        return { ok: true, data: { days }, reply: '**' + Math.max(0, days) + ' days since ' + fmtDateLong(past.getTime()) + '**' };
      }
    },
    dateTimeNow: {
      title: 'Date & time', desc: 'current date/time',
      run() {
        const n = new Date();
        return { ok: true, reply: '🗓 **' + n.toLocaleDateString('en-MY', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + '**\n⏰ ' + n.toLocaleTimeString('en-MY', { hour12: false }) + ' (' + Intl.DateTimeFormat().resolvedOptions().timeZone + ')' };
      }
    },
    wordCount: {
      title: 'Word count', desc: 'word count of text',
      run(args) {
        const st = wordStats(args.text);
        return { ok: true, data: st, reply: '**' + st.words + ' words** · ' + st.chars + ' characters · ' + st.sentences + ' sentences · ~' + st.readingMin + ' min read' };
      }
    },
    jsonFormat: {
      title: 'JSON formatter', desc: 'pretty-print JSON',
      run(args) {
        let obj;
        try { obj = JSON.parse(args.text); } catch (e) { throw new Error('Invalid JSON: ' + e.message); }
        return { ok: true, reply: 'Formatted JSON:\n```json\n' + JSON.stringify(obj, null, 2) + '\n```' };
      }
    }
  };

  function scriptsRun(name, args) {
    const sc = SCRIPTS[name];
    if (!sc) throw new Error('Unknown script "' + name + '"');
    return sc.run(args || {});
  }

  /* ================================================================
   * MEMORY ENGINE
   * ================================================================ */

  /** @returns {Array} */
  function memList() { const a = aiData().memories; return Array.isArray(a) ? a : (aiData().memories = []); }

  function guessCategory(text) {
    const t = String(text).toLowerCase();
    if (/\bmy name is\b|\bi am\b|\bi work as\b|\bi live in\b|\bbirthday\b/.test(t)) return 'profile';
    if (/\bi (?:prefer|like|love|hate|dislike|always|usually|never)\b|\bfavorite\b/.test(t)) return 'preferences';
    if (/\bdecided\b|\bdecision\b|\bagreed to\b|\bchose\b/.test(t)) return 'decisions';
    if (/\bproject\b|\bivezone\b|\bmgm\b|\bfleet\b|\bdeploy\b|\bapi\b|\bserver\b/.test(t)) return 'projects';
    return 'episodic';
  }

  function memoryAdd(opts) {
    const title = String(opts.title || '').trim();
    const content = String(opts.content || '').trim();
    if (!title && !content) throw new Error('Memory needs a title or content');
    const now = Date.now();
    const m = {
      id: uid(),
      title: title || clip(content, 48),
      content,
      category: CATEGORIES.indexOf(opts.category) >= 0 ? opts.category : 'episodic',
      tags: (opts.tags || []).map(t => String(t).trim()).filter(Boolean),
      importance: Math.max(1, Math.min(5, parseInt(opts.importance, 10) || 3)),
      source: opts.source || 'manual',
      created: now,
      updated: now
    };
    memList().push(m);
    return m;
  }

  function memoryUpdate(id, patch) {
    const m = memList().find(x => x.id === id);
    if (!m) throw new Error('Memory not found');
    if ('title' in patch) m.title = String(patch.title).trim() || m.title;
    if ('content' in patch) m.content = String(patch.content).trim();
    if ('category' in patch && CATEGORIES.indexOf(patch.category) >= 0) m.category = patch.category;
    if ('tags' in patch) m.tags = (patch.tags || []).map(t => String(t).trim()).filter(Boolean);
    if ('importance' in patch) m.importance = Math.max(1, Math.min(5, parseInt(patch.importance, 10) || 3));
    m.updated = Date.now();
    return m;
  }

  function memoryRemove(id) {
    const a = memList();
    const i = a.findIndex(x => x.id === id);
    if (i < 0) return false;
    a.splice(i, 1);
    return true;
  }

  function memoryGet(id) { return memList().find(x => x.id === id) || null; }

  /**
   * Search + filter + sort memories.
   * @param {string} q - free text (title/content/tags); '' returns all
   * @param {{category?: string, minImportance?: number, sort?: 'updated'|'created'|'importance'}} [opts]
   */
  function memorySearch(q, opts) {
    opts = opts || {};
    const query = normText(q);
    const terms = query ? query.split(' ').filter(Boolean) : [];
    let out = memList().filter(m => {
      if (opts.category && m.category !== opts.category) return false;
      if (opts.minImportance && (m.importance || 0) < opts.minImportance) return false;
      if (!terms.length) return true;
      const hay = normText(m.title + ' ' + m.content + ' ' + (m.tags || []).join(' '));
      return terms.every(t => hay.indexOf(t) >= 0);
    });
    const sort = opts.sort || 'updated';
    out.sort((a, b) => sort === 'created' ? (b.created || 0) - (a.created || 0)
      : sort === 'importance' ? (b.importance || 0) - (a.importance || 0) || (b.updated || 0) - (a.updated || 0)
        : (b.updated || 0) - (a.updated || 0));
    return out;
  }

  /** Grouped by day, newest first: [{date:'2026-11-30', items:[...]}] */
  function memoryTimeline() {
    const groups = [];
    const byDay = {};
    const sorted = [...memList()].sort((a, b) => (b.created || 0) - (a.created || 0));
    for (const m of sorted) {
      const k = dayStr(m.created || m.updated || Date.now());
      if (!byDay[k]) { byDay[k] = { date: k, items: [] }; groups.push(byDay[k]); }
      byDay[k].items.push(m);
    }
    return groups;
  }

  /** Duplicate detection: normalized title equality or containment. */
  function memoryFindDuplicates(candidate) {
    const ct = normText(candidate.title || candidate.content);
    if (!ct) return [];
    return memList().filter(m => {
      if (candidate.id && m.id === candidate.id) return false;
      const mt = normText(m.title);
      return mt === ct || (mt.length > 3 && ct.indexOf(mt) >= 0) || (ct.length > 3 && mt.indexOf(ct) >= 0);
    });
  }

  /* ================================================================
   * QUICK CAPTURE
   * ================================================================ */

  function capList() { const a = aiData().captures; return Array.isArray(a) ? a : (aiData().captures = []); }

  /** Heuristic type detection from the text prefix. */
  function captureDetectType(text) {
    const t = String(text || '').trim().toLowerCase();
    const m = t.match(/^(idea|task|note|reminder|update|thought)\b\s*[:：-]?/);
    if (m) return m[1];
    if (/^(remind me|dont forget|don't forget|remember to)\b/.test(t)) return 'reminder';
    if (/^(buy|call|email|send|pay|book|fix|check)\b/.test(t)) return 'task';
    return 'note';
  }

  function captureAdd(text, type, projectId) {
    const body = String(text || '').trim();
    if (!body) throw new Error('Capture text is empty');
    const c = {
      id: uid(),
      text: body,
      type: CAPTURE_TYPES.indexOf(type) >= 0 ? type : captureDetectType(body),
      projectId: projectId || null,
      memoryId: null,
      processed: false,
      created: Date.now()
    };
    capList().push(c);
    return c;
  }

  /** @param {{type?: string, show?: 'open'|'done'|'all'}} opts */
  function captureListFetch(opts) {
    opts = opts || {};
    let list = [...capList()].sort((a, b) => b.created - a.created);
    if (opts.type) list = list.filter(c => c.type === opts.type);
    if (opts.show === 'open') list = list.filter(c => !c.processed);
    else if (opts.show === 'done') list = list.filter(c => c.processed);
    return list;
  }

  function captureSetProcessed(id, processed) {
    const c = capList().find(x => x.id === id);
    if (!c) throw new Error('Capture not found');
    c.processed = processed !== false;
    return c;
  }

  function captureRemove(id) {
    const a = capList();
    const i = a.findIndex(x => x.id === id);
    if (i < 0) return false;
    a.splice(i, 1);
    return true;
  }

  /** Organize later: promote a capture into a memory. */
  function capturePromote(id, opts) {
    opts = opts || {};
    const c = capList().find(x => x.id === id);
    if (!c) throw new Error('Capture not found');
    const m = memoryAdd({ title: clip(opts.title || c.text, 48), content: c.text, category: opts.category, importance: opts.importance, tags: [], source: 'capture' });
    c.memoryId = m.id;
    c.processed = true;
    return m;
  }

  /* ================================================================
   * INTELLIGENCE ROUTER v0 — rule-based, script-first, DB-first
   * ================================================================ */

  function replyOf(script, args) {
    try {
      const r = SCRIPTS[script].run(args);
      return { reply: r.reply, via: 'script', data: r.data || null };
    } catch (e) {
      return { reply: '⚠ ' + e.message, via: 'script' };
    }
  }

  function fmtMemLine(m) {
    const stars = '★'.repeat(m.importance || 0) + '☆'.repeat(5 - (m.importance || 0));
    return '- **' + clip(m.title, 60) + '** (' + m.category + ', ' + stars + ')' + (m.content ? ' — ' + clip(m.content, 90) : '');
  }

  function findProject(q) {
    const needle = normText(q);
    const ps = db().projects || [];
    return ps.find(p => normText(p.title) === needle)
      || ps.find(p => normText(p.title).indexOf(needle) >= 0)
      || ps.find(p => needle.indexOf(normText(p.title)) >= 0 && normText(p.title).length > 3)
      || null;
  }

  function taskSnapshot() {
    const open = captureListFetch({ type: 'task', show: 'open' });
    const goals = (db().life && db().life.goals || []).filter(g => !g.done);
    return { open, goals };
  }

  const RULES = [
    {
      name: 'help', via: 'help',
      match: t => /^(?:help|\?|what can you do|capabilities|commands)\??$/i.test(t),
      run: () => ({
        reply: 'Here is what I can do — **all offline, no AI API needed**:\n'
          + '- **Math** — `12*(3+4)`, `calc: 2^10`\n'
          + '- **Percentages** — `15% of 240` · `what percent is 30 of 200` · `percent change from 80 to 100`\n'
          + '- **Dates** — `days until 2027-01-01` · `days since 2025-06-01` · `what time is it`\n'
          + '- **Memory** — `remember that ...` · `search memories for wifi` · `what do you know about X`\n'
          + '- **Capture** — `idea: ...` · `task: ...` · `note: ...` · `reminder: ...`\n'
          + '- **Your data** — `search notes vpn` · `search projects` · `list tasks`\n'
          + '- **Projects** — `progress of IVEZONE` · `project report` · `which projects have not been updated` · `what should I work on next`\n'
          + '- **Text** — `word count: ...` · `format json: {...}`\n\n'
          + 'Free-form questions need an AI provider (Phase 2) — everything above runs locally.'
      })
    },
    {
      name: 'capture-prefixed', via: 'capture',
      match: t => { const m = t.match(/^(idea|task|note|reminder|update|thought)\s*[:：]\s*([\s\S]+)$/i); return m ? { type: m[1].toLowerCase(), text: m[2] } : null; },
      run: a => { const c = captureAdd(a.text, a.type); return { reply: '📌 Captured as **' + c.type + '**: _' + clip(c.text, 80) + '_\nFind it in AI → Quick Capture.', via: 'capture', data: { id: c.id } }; }
    },
    {
      name: 'capture-verb', via: 'capture',
      match: t => { const m = t.match(/^capture\s+([\s\S]+)$/i); return m ? { text: m[1] } : null; },
      run: a => { const c = captureAdd(a.text); return { reply: '📌 Captured as **' + c.type + '**: _' + clip(c.text, 80) + '_\nFind it in AI → Quick Capture.', via: 'capture', data: { id: c.id } }; }
    },
    {
      name: 'remember', via: 'memory',
      match: t => { const m = t.match(/^(?:remember(?:\s+that)?|note\s+that|memorize)\s*[:：]?\s*([\s\S]+)$/i); return m ? { content: m[1] } : null; },
      run: a => {
        const cat = guessCategory(a.content);
        const m = memoryAdd({ title: clip(a.content, 48), content: a.content, category: cat, source: 'chat', importance: 3 });
        return { reply: '🧠 Remembered (**' + m.category + '**): _' + clip(m.title, 80) + '_\nManage it in AI → Memory.', via: 'memory', data: { id: m.id } };
      }
    },
    {
      name: 'memory-know-about', via: 'memory',
      match: t => { const m = t.match(/^what\s+do\s+you\s+(?:remember|know)\s+about\s+(.+?)\s*\??$/i); return m ? { q: m[1] } : null; },
      run: a => memorySearchReply(a.q)
    },
    {
      name: 'memory-search', via: 'memory',
      match: t => { const m = t.match(/^(?:search|find|show|list)\s+(?:my\s+)?memor(?:y|ies|ies)(?:\s+(?:for|about|on|containing))?\s*(.*?)\s*\??$/i); return m ? { q: m[1] } : null; },
      run: a => memorySearchReply(a.q)
    },
    {
      name: 'percent-of', via: 'script',
      match: t => { const m = t.match(/([\d.,]+)\s*%\s*of\s*([\d.,]+)/i); return m ? { a: num(m[1]), b: num(m[2]) } : null; },
      run: a => replyOf('percentOf', a)
    },
    {
      name: 'percent-is', via: 'script',
      match: t => { const m = t.match(/^(?:what\s+percent(?:age)?\s+is|what\s+is\s+the\s+percent(?:age)?\s+of)\s+([\d.,]+)\s+of\s+([\d.,]+)\s*\??$/i); return m ? { a: num(m[1]), b: num(m[2]) } : null; },
      run: a => replyOf('percentIs', a)
    },
    {
      name: 'percent-is-2', via: 'script',
      match: t => { const m = t.match(/^([\d.,]+)\s+is\s+what\s+percent(?:age)?\s+of\s+([\d.,]+)\s*\??$/i); return m ? { a: num(m[1]), b: num(m[2]) } : null; },
      run: a => replyOf('percentIs', a)
    },
    {
      name: 'percent-change', via: 'script',
      match: t => { const m = t.match(/percent(?:age)?\s+(?:change|difference)\s+(?:from\s+)?([\d.,]+)\s+to\s+([\d.,]+)/i); return m ? { a: num(m[1]), b: num(m[2]) } : null; },
      run: a => replyOf('percentChange', a)
    },
    {
      name: 'days-until', via: 'script',
      match: t => { const m = t.match(/days?\s+(?:until|till|to)\s+(\d{4}-\d{1,2}-\d{1,2})/i); return m ? { date: m[1] } : null; },
      run: a => replyOf('daysUntil', a)
    },
    {
      name: 'days-since', via: 'script',
      match: t => { const m = t.match(/days?\s+since\s+(\d{4}-\d{1,2}-\d{1,2})/i); return m ? { date: m[1] } : null; },
      run: a => replyOf('daysSince', a)
    },
    {
      name: 'date-time', via: 'script',
      match: t => /^(?:what(?:'|’s| is)?\s+(?:the\s+)?(?:current\s+)?(?:date|time)(?:\s+(?:is\s+it|now|today))?|what\s+time\s+is\s+it|what\s+day\s+is\s+(?:it|today))\s*\??$/i.test(t),
      run: () => replyOf('dateTimeNow', {})
    },
    {
      name: 'stale-projects', via: 'db',
      match: t => /(?:which\s+)?projects?\s+(?:that\s+)?(?:have\s+not|haven't|haven’t|not)\s+been\s+updated/i.test(t) || /which\s+project.*stale/i.test(t),
      run: () => {
        const act = (db().projects || []).filter(p => p.status !== 'done').sort((a, b) => (a.updated || 0) - (b.updated || 0));
        if (!act.length) return { reply: 'No active projects.', via: 'db' };
        const STALE = 14 * 86400000;
        const stale = act.filter(p => Date.now() - (p.updated || 0) > STALE);
        const lines = (stale.length ? stale : act.slice(0, 3)).map(p => '- **' + p.title + '** — updated ' + ago(p.updated || 0) + ', ' + (p.progress || 0) + '% done');
        return { reply: (stale.length ? '⟳ **Projects not updated in 14+ days:**\n' : 'All projects were updated within the last 14 days. Longest quiet stretch:\n') + lines.join('\n'), via: 'db' };
      }
    },
    {
      name: 'next-work', via: 'db',
      match: t => /^what\s+should\s+i\s+(?:work\s+on|do|focus\s+on)\s+next\s*\??$/i.test(t),
      run: () => {
        const { open, goals } = taskSnapshot();
        const act = (db().projects || []).filter(p => p.status !== 'done').sort((a, b) => (a.updated || 0) - (b.updated || 0));
        const parts = [];
        if (open.length) parts.push('**Open task captures:**\n' + open.slice(0, 5).map(c => '- [ ] ' + clip(c.text, 70)).join('\n'));
        if (goals.length) parts.push('**Goals in progress:**\n' + goals.slice(0, 3).map(g => '- ' + g.title + ' (' + (g.progress || 0) + '%)').join('\n'));
        if (act.length) {
          const p = act[0];
          parts.push('**Project needing attention:** *' + p.title + '* — not touched for ' + ago(p.updated || 0) + ', at ' + (p.progress || 0) + '%.');
        }
        if (!parts.length) return { reply: 'Nothing pending — no open tasks, goals, or active projects. Enjoy the calm.', via: 'db' };
        return { reply: parts.join('\n\n'), via: 'db' };
      }
    },
    {
      name: 'project-report', via: 'db',
      match: t => /^(?:project\s+(?:status\s+)?report|report\s+on\s+(?:my\s+)?projects?|projects?\s+summary|status\s+report)\s*\??$/i.test(t),
      run: () => {
        const ps = db().projects || [];
        if (!ps.length) return { reply: 'No projects yet — create one in Projects → Active Projects.', via: 'db' };
        const act = ps.filter(p => p.status !== 'done');
        const done = ps.length - act.length;
        const lines = act.sort((a, b) => (b.updated || 0) - (a.updated || 0)).map(p => '- **' + p.title + '** — ' + (p.progress || 0) + '% · updated ' + ago(p.updated || 0));
        return { reply: '📊 **Project report** — ' + act.length + ' active · ' + done + ' completed\n' + (lines.join('\n') || '_none active_'), via: 'db' };
      }
    },
    {
      name: 'progress-of', via: 'db',
      match: t => { const m = t.match(/^(?:what(?:'|’s| is)\s+the\s+)?(?:current\s+)?(?:progress|status)\s+(?:of|on|for)\s+(.+?)\s*\??$/i) || t.match(/^how\s+is\s+(.+?)\s+going\s*\??$/i); return m ? { q: m[1] } : null; },
      run: a => {
        const p = findProject(a.q);
        if (!p) return { reply: 'No project matching _' + clip(a.q, 40) + '_. Try `project report` to see everything.', via: 'db' };
        return {
          reply: '🚀 **' + p.title + '** — ' + (p.status === 'done' ? '✅ completed ' + ago(p.doneAt || p.updated || 0) : 'updated ' + ago(p.updated || 0)) + '\n- Progress: **' + (p.status === 'done' ? 100 : (p.progress || 0)) + '%**\n' + (p.notes ? '- Notes: ' + clip(p.notes, 140) : ''),
          via: 'db', data: { id: p.id }
        };
      }
    },
    {
      name: 'db-search', via: 'db',
      match: t => {
        const m = t.match(/^(?:search|find|list|show)\s+(?:my\s+|all\s+)?(?:unfinished\s+|open\s+|active\s+|completed\s+)?(notes?|ideas?|projects?|knowledge|bookmarks?|captures?|records?|goals?|tasks?)\s*(?:for|about|containing|with|matching)?\s*(.*?)\s*\??$/i);
        return m ? { kind: m[1].toLowerCase(), q: m[2] } : null;
      },
      run: a => dbSearchReply(a.kind, a.q)
    },
    {
      name: 'word-count', via: 'script',
      match: t => { const m = t.match(/^(?:word\s*count|count\s+(?:the\s+)?words)\s*(?:in|for|:|：)?\s*([\s\S]+)$/i); return m ? { text: m[1] } : null; },
      run: a => replyOf('wordCount', a)
    },
    {
      name: 'json-format', via: 'script',
      match: t => { const m = t.match(/^(?:format|pretty(?:\s*print)?)\s+json\s*[:：]?\s*([\s\S]+)$/i); return m ? { text: m[1] } : null; },
      run: a => replyOf('jsonFormat', a)
    },
    {
      name: 'calc-explicit', via: 'script',
      match: t => { const m = t.match(/^(?:calc(?:ulate)?|compute|math)\s*[:：]?\s*([\d\s+\-*/%^().,×÷]+)$/i); return m ? { expr: m[1] } : null; },
      run: a => replyOf('calc', a)
    },
    {
      name: 'calc-bare', via: 'script',
      match: t => {
        if (!/^[\d\s+\-*/%^().,×÷]+$/.test(t)) return null;
        if (!/\d/.test(t) || !/[+*/%^]/.test(t) && !/\d\s*[-]\s*\d/.test(t)) return null;
        if (/\d{4}-\d{1,2}-\d{1,2}/.test(t)) return null; // don't eat dates
        return { expr: t };
      },
      run: a => replyOf('calc', a)
    }
  ];

  function memorySearchReply(q) {
    const res = memorySearch(q, { sort: 'updated' });
    if (!res.length) return { reply: q ? 'I have no memories matching _' + clip(q, 40) + '_. Save some with `remember that ...`.' : 'No memories saved yet — teach me with `remember that ...`.', via: 'memory' };
    const lines = res.slice(0, 8).map(fmtMemLine);
    return { reply: '🧠 **' + res.length + ' memor' + (res.length === 1 ? 'y' : 'ies') + '**' + (q ? ' matching _' + clip(q, 40) + '_' : '') + (res.length > 8 ? ' (top 8)' : '') + ':\n' + lines.join('\n'), via: 'memory' };
  }

  function dbSearchReply(kindRaw, q) {
    const kind = kindRaw.replace(/s$/, '');
    const query = normText(q);
    const D = db();
    const hit = arr => (arr || []).filter(x => {
      if (!query) return true;
      const hay = normText([x.title, x.body, x.notes, x.desc, x.text, x.url].filter(Boolean).join(' '));
      return hay.indexOf(query) >= 0 || query.split(' ').every(t => hay.indexOf(t) >= 0);
    });
    const cap = lines => lines.length > 8 ? lines.slice(0, 8).concat(['_… ' + (lines.length - 8) + ' more_']) : lines;
    let title, items;
    if (kind === 'note') { title = 'notes'; items = hit(D.brain && D.brain.notes).sort((a, b) => (b.updated || 0) - (a.updated || 0)).map(n => '- **' + clip(n.title, 60) + '** — ' + clip(n.body, 80)); }
    else if (kind === 'idea') { title = 'ideas'; items = hit(D.brain && D.brain.ideas).sort((a, b) => (b.updated || 0) - (a.updated || 0)).map(n => '- **' + clip(n.title, 60) + '** — ' + clip(n.body, 80)); }
    else if (kind === 'knowledge') { title = 'knowledge items'; items = hit(D.brain && D.brain.knowledge).sort((a, b) => (b.updated || 0) - (a.updated || 0)).map(n => '- **' + clip(n.title, 60) + '** — ' + clip(n.body, 80)); }
    else if (kind === 'bookmark') { title = 'bookmarks'; items = hit(D.brain && D.brain.bookmarks).map(n => '- [' + clip(n.title, 60) + '](' + n.url + ')' + (n.desc ? ' — ' + clip(n.desc, 70) : '')); }
    else if (kind === 'project') { items = hit(D.projects).sort((a, b) => (b.updated || 0) - (a.updated || 0)).map(p => '- **' + p.title + '** (' + (p.status === 'done' ? 'done' : 'active') + ', ' + (p.status === 'done' ? 100 : p.progress || 0) + '%) — updated ' + ago(p.updated || 0)); title = 'projects'; }
    else if (kind === 'record') { title = 'records'; items = hit(D.life && D.life.records).sort((a, b) => (b.updated || 0) - (a.updated || 0)).map(n => '- **' + clip(n.title, 60) + '** — ' + clip(n.body, 80)); }
    else if (kind === 'goal') { title = 'goals'; items = hit(D.life && D.life.goals).sort((a, b) => (a.done ? 1 : 0) - (b.done ? 1 : 0)).map(g => '- ' + (g.done ? '[x] ' : '[ ] ') + g.title + ' (' + (g.done ? 100 : g.progress || 0) + '%)'); }
    else if (kind === 'capture') { items = hit(aiData().captures).sort((a, b) => b.created - a.created).map(c => '- (' + c.type + (c.processed ? ', done' : '') + ') ' + clip(c.text, 80)); title = 'captures'; }
    else if (kind === 'task') {
      const { open, goals } = taskSnapshot();
      const lines = open.map(c => '- [ ] (' + (c.created ? new Date(c.created).toLocaleDateString('en-MY') : '') + ') ' + clip(c.text, 70))
        .concat(goals.map(g => '- [ ] 🎯 ' + g.title + ' (' + (g.progress || 0) + '%)'));
      return { reply: lines.length ? '📋 **Open tasks** (' + open.length + ' captures · ' + goals.length + ' goals):\n' + cap(lines).join('\n') : 'No open tasks or goals — all clear.', via: 'db' };
    }
    else return { reply: 'I can search notes, ideas, knowledge, bookmarks, projects, records, goals, tasks, and captures.', via: 'db' };
    if (!items.length) return { reply: 'No ' + title + (query ? ' matching _' + clip(q, 40) + '_' : '') + '.', via: 'db' };
    return { reply: '🗄 **' + items.length + ' ' + title + '**' + (query ? ' matching _' + clip(q, 40) + '_' : '') + ':\n' + cap(items).join('\n'), via: 'db' };
  }

  function fallbackReply() {
    return 'I couldn\'t map that to a local capability, and **no AI provider is connected yet**.\n\n'
      + 'Things I can do right now, fully offline:\n'
      + '- Math — `12*(3+4)`\n'
      + '- Percentages — `15% of 240`\n'
      + '- Dates — `days until 2027-01-01`\n'
      + '- Memory — `remember that ...`\n'
      + '- Capture — `idea: ...` / `task: ...`\n'
      + '- Your data — `search notes vpn` · `project report`\n\n'
      + 'Type **help** for the full list.';
  }

  /** Route + execute. Saves usage counters (caller should IVEDB.save() or use chat.ask).
   *  opts.history: prior [{role:'user'|'assistant', content}] for provider context. */
  async function routerHandle(text, opts) {
    opts = opts || {};
    const t = String(text || '').trim();
    if (!t) throw new Error('Empty message');
    for (const rule of RULES) {
      let args = null;
      try { args = rule.match(t); } catch (e) { args = null; }
      if (!args) continue;
      try {
        const out = await rule.run(args, t);
        aiData().usage.localAnswers = (aiData().usage.localAnswers || 0) + 1;
        return { reply: out.reply, via: out.via || rule.via || 'local', data: out.data || null };
      } catch (e) {
        return { reply: '⚠ ' + (e && e.message || 'Something went wrong'), via: 'error' };
      }
    }
    // Nothing deterministic matched — optional AI provider
    const p = providersActive();
    if (p && p.available && p.available()) {
      try {
        const reply = await p.chat(buildProviderMessages(t, opts.history, opts.summary));
        aiData().usage.aiCalls = (aiData().usage.aiCalls || 0) + 1;
        return { reply: String(reply), via: 'ai' };
      } catch (e) {
        return { reply: '⚠ AI provider error: ' + (e && e.message || 'unknown') + '\n\n' + fallbackReply(), via: 'error' };
      }
    }
    return { reply: fallbackReply(), via: 'local' };
  }

  /**
   * Provider message payload: system context (persona + rolling summary +
   * relevant memories) + recent conversation history + the new user message.
   */
  function buildProviderMessages(userText, history, summary) {
    const limit = aiData().settings.contextMessages || 12;
    const hist = (Array.isArray(history) ? history : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && m.content)
      .slice(-limit)
      .map(m => ({ role: m.role, content: String(m.content) }));
    return [{ role: 'system', content: buildSystemPrompt(userText, summary) }].concat(hist, [{ role: 'user', content: userText }]);
  }

  /** System prompt: persona + date + rolling summary + profile/preferences memories + memories relevant to the question. */
  function buildSystemPrompt(userText, summary) {
    const parts = [
      'You are IVEZONE AI (IVEbot), the personal assistant inside IVEZONE — a login-gated personal operations portal (apps, projects, notes, goals, files, GitHub repos).',
      'Reply in the same language the user writes in (English, Chinese or Bahasa Malaysia).',
      'Today is ' + new Date().toLocaleDateString('en-MY', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + '.',
      'Simple math, percentages, dates, memory recall and data searches are normally answered by the built-in local engine before you are asked — focus on open questions, explanations, writing and reasoning.'
    ];
    if (summary) parts.push('Summary of the earlier part of this conversation (older messages were compressed):\n' + summary);
    const prof = memorySearch('', { category: 'profile' })
      .concat(memorySearch('', { category: 'preferences' }))
      .sort((a, b) => (b.importance || 0) - (a.importance || 0))
      .slice(0, 4);
    const rel = memorySearch(userText, { sort: 'importance' }).filter(m => prof.indexOf(m) < 0).slice(0, 5);
    const mems = prof.concat(rel);
    if (mems.length) {
      parts.push('Known context about the user (memories, most relevant first):\n'
        + mems.map(m => '- [' + m.category + '] ' + clip(m.title, 60) + (m.content ? ' — ' + clip(m.content, 160) : '')).join('\n'));
    }
    parts.push('Reply concisely in markdown-lite (**bold**, `code`, - bullets). Use only the memories above for personal facts — never invent user data.');
    return parts.join('\n\n');
  }

  /* ================================================================
   * PROVIDER MANAGER — unified interface, none required
   * ================================================================ */
  /**
   * Provider interface:
   *   {
   *     label: string,
   *     available(): boolean,          // sync, uses cached probe result
   *     probe(): Promise<boolean>,     // re-check backend availability
   *     chat(messages): Promise<string>,
   *   }
   * API keys must NEVER live in the frontend: Gemini calls are proxied by the
   * IVE backend (env-var key + auth there). The proxy base URL comes from
   * config.js `aiProxy` (falls back to `tokenApi` — same backend).
   */
  function aiConfig() {
    const c = (typeof window !== 'undefined' && window.IVEZONE_CONFIG) || {};
    const base = c.aiProxy || c.tokenApi || '';
    return { base: String(base).replace(/\/$/, ''), apiKey: c.tokenKey || '' };
  }
  function aiHeaders(extra) {
    const h = Object.assign({ Accept: 'application/json' }, extra || {});
    const key = aiConfig().apiKey;
    if (key) h['x-api-key'] = key;
    return h;
  }
  let gemOk = false;      // cached availability (updated by probe / chat errors)
  let gemProbed = false;  // has a probe ever completed?
  let gemLastErr = '';
  const PROVIDERS = Object.create(null);
  PROVIDERS.gemini = {
    label: 'Google Gemini — via IVE backend',
    available() { return gemOk; },
    async probe() {
      const { base } = aiConfig();
      if (!base) { gemOk = false; gemProbed = true; gemLastErr = 'no proxy configured'; return false; }
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 5000);
        const r = await fetch(base + '/api/ai/status', { headers: aiHeaders(), signal: ac.signal });
        clearTimeout(t);
        const d = await r.json();
        gemOk = !!(d && d.available === true);
        gemLastErr = gemOk ? '' : (d && d.available === false ? 'server has no GEMINI_API_KEY' : 'HTTP ' + r.status);
      } catch (e) {
        gemOk = false;
        gemLastErr = e.name === 'AbortError' ? 'backend timeout' : e.message;
      }
      gemProbed = true;
      return gemOk;
    },
    async chat(messages) {
      const { base } = aiConfig();
      if (!base) throw new Error('AI backend not configured (set aiProxy/tokenApi in config.js)');
      let r;
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 70000);
        r = await fetch(base + '/api/ai/chat', {
          method: 'POST',
          headers: aiHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ messages }),
          signal: ac.signal
        });
        clearTimeout(t);
      } catch (e) {
        gemOk = false;
        throw new Error(e.name === 'AbortError' ? 'AI backend timed out' : 'AI backend unreachable');
      }
      const d = await r.json().catch(() => null);
      if (!r.ok || !d || typeof d.reply !== 'string') {
        if (r.status === 503) gemOk = false; // backend has no key — stop trying until next probe
        throw new Error((d && d.error) || 'HTTP ' + r.status);
      }
      gemOk = true;
      gemLastErr = '';
      return d.reply;
    }
  };
  function providersActive() {
    let name = aiData().settings && aiData().settings.provider;
    if (name === 'glm') name = 'gemini'; // v2.0 legacy setting — GLM replaced by Gemini in v2.1
    return name ? (PROVIDERS[name] || null) : null;
  }
  /** UI-facing provider status (no key material). */
  function providersStatus() {
    const p = providersActive();
    return {
      enabled: !!(aiData().settings && aiData().settings.provider),
      provider: p ? p.label : '',
      available: !!(p && p.available && p.available()),
      probed: gemProbed,
      lastError: gemLastErr,
      proxyConfigured: !!aiConfig().base
    };
  }

  /* ================================================================
   * CHAT ENGINE — provider-independent
   * ================================================================ */

  function chatAutoTitle(text) {
    let s = String(text || '').trim().replace(/^(idea|task|note|reminder|update|thought)\s*[:：]\s*/i, '').replace(/^(remember(?:\s+that)?|note\s+that|memorize|capture|help|calc(?:ulate)?|search|find|list|show|what|how)\b\s*/i, '');
    s = s.replace(/\s+/g, ' ');
    if (!s) s = 'Chat ' + new Date().toLocaleDateString('en-MY', { day: 'numeric', month: 'short' });
    const words = s.split(' ').slice(0, 7).join(' ');
    return clip(words, 42);
  }

  function chatCreate(title) {
    const now = Date.now();
    const c = { id: uid(), title: String(title || '').trim() || 'New chat', created: now, updated: now, messages: [] };
    aiData().conversations.push(c);
    return c;
  }

  function chatList() { return [...(aiData().conversations || [])].sort((a, b) => (b.updated || 0) - (a.updated || 0)); }

  function chatGet(id) { return (aiData().conversations || []).find(c => c.id === id) || null; }

  function chatRename(id, title) {
    const c = chatGet(id);
    if (!c) throw new Error('Conversation not found');
    const t = String(title || '').trim();
    if (!t) throw new Error('Title cannot be empty');
    c.title = t;
    c.updated = Date.now();
    return c;
  }

  function chatRemove(id) {
    const a = aiData().conversations || [];
    const i = a.findIndex(c => c.id === id);
    if (i < 0) return false;
    a.splice(i, 1);
    return true;
  }

  function chatTrim(conv) {
    if (conv.messages.length > CHAT_MAX_MESSAGES) conv.messages = conv.messages.slice(-CHAT_MAX_MESSAGES);
  }

  /** Send a user message; router/provider produces the assistant reply. Saves. */
  async function chatAsk(convId, text) {
    const conv = chatGet(convId);
    if (!conv) throw new Error('Conversation not found');
    const content = String(text || '').trim();
    if (!content) throw new Error('Empty message');
    const limit = aiData().settings.contextMessages || 12;
    const history = conv.messages
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .slice(-limit)
      .map(m => ({ role: m.role, content: m.content }));
    conv.messages.push({ id: uid(), role: 'user', content, ts: Date.now() });
    let am;
    try {
      const res = await routerHandle(content, { history, summary: conv.summary });
      am = { id: uid(), role: 'assistant', content: res.reply, ts: Date.now(), via: res.via, meta: res.data || null };
    } catch (e) {
      am = { id: uid(), role: 'assistant', content: '⚠ ' + (e && e.message || 'Something went wrong'), ts: Date.now(), via: 'error' };
    }
    conv.messages.push(am);
    chatTrim(conv);
    conv.updated = Date.now();
    const userCount = conv.messages.filter(m => m.role === 'user').length;
    if (userCount === 1 || conv.title === 'New chat') conv.title = chatAutoTitle(content);
    save();
    if (am.via === 'ai') chatSummarizeIfNeeded(conv); // fire-and-forget rolling compression
    return am;
  }

  /** Rolling context-window compression: once a conversation outgrows the
   *  configured context window, summarize the older half once (via the active
   *  provider) and keep it in conv.summary — it is then prepended to the system
   *  prompt on every later turn. Best-effort; never blocks or fails the chat.
   *  Per-conversation summaries mean no cross-conversation state is shared. */
  let summarizeBusy = false;
  async function chatSummarizeIfNeeded(conv) {
    if (summarizeBusy) return;
    const keep = Math.max(2, Math.min(24, aiData().settings.contextMessages || 12));
    const msgs = (conv.messages || []).filter(m => m.role === 'user' || m.role === 'assistant');
    const overflow = msgs.length - (keep + 4);
    if (overflow < 6) return; // not enough history yet
    if (typeof conv.summary === 'string' && (conv.summarizedUpTo || 0) >= overflow) return; // already current
    const p = providersActive();
    if (!p || !p.available()) return;
    summarizeBusy = true;
    try {
      const older = msgs.slice(0, overflow);
      const transcript = older.map(m => (m.role === 'user' ? 'User' : 'IVEbot') + ': ' + clip(String(m.content), 400)).join('\n');
      const summary = await p.chat([
        { role: 'system', content: 'You compress chat history. Output ONLY a terse bullet summary (max 80 words) of the facts, decisions and open threads. No preamble, no headings.' },
        { role: 'user', content: transcript }
      ]);
      conv.summary = clip(String(summary), 900);
      conv.summarizedUpTo = overflow;
      save();
    } catch (e) { /* best-effort */ }
    finally { summarizeBusy = false; }
  }

  /** Re-run the pipeline for the last exchange. Saves. */
  async function chatRegenerate(convId) {
    const conv = chatGet(convId);
    if (!conv) throw new Error('Conversation not found');
    let aiIdx = -1;
    for (let i = conv.messages.length - 1; i >= 0; i--) if (conv.messages[i].role === 'assistant') { aiIdx = i; break; }
    if (aiIdx < 0) throw new Error('Nothing to regenerate');
    let userIdx = -1;
    for (let i = aiIdx - 1; i >= 0; i--) if (conv.messages[i].role === 'user') { userIdx = i; break; }
    if (userIdx < 0) throw new Error('No user message to regenerate from');
    const userText = conv.messages[userIdx].content;
    const limit = aiData().settings.contextMessages || 12;
    const history = conv.messages.slice(0, userIdx)
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .slice(-limit)
      .map(m => ({ role: m.role, content: m.content }));
    const res = await routerHandle(userText, { history, summary: conv.summary });
    conv.messages[aiIdx] = { id: uid(), role: 'assistant', content: res.reply, ts: Date.now(), via: res.via, meta: res.data || null };
    conv.updated = Date.now();
    save();
    return conv.messages[aiIdx];
  }

  /* ================================================================
   * public API
   * ================================================================ */
  return {
    VERSION,
    CHAT_MAX_MESSAGES,
    CATEGORIES,
    CAPTURE_TYPES,
    ai: aiData,
    md,
    scripts: { evalExpr, run: scriptsRun, list: () => Object.keys(SCRIPTS).map(k => ({ name: k, title: SCRIPTS[k].title, desc: SCRIPTS[k].desc })) },
    router: { handle: routerHandle },
    memories: {
      add: memoryAdd, update: memoryUpdate, remove: memoryRemove, get: memoryGet,
      search: memorySearch, timeline: memoryTimeline, findDuplicates: memoryFindDuplicates,
      list: () => [...memList()]
    },
    captures: {
      add: captureAdd, detectType: captureDetectType, list: captureListFetch,
      setProcessed: captureSetProcessed, remove: captureRemove, promote: capturePromote,
      all: () => [...capList()]
    },
    chat: {
      create: chatCreate, list: chatList, get: chatGet, rename: chatRename, remove: chatRemove,
      ask: chatAsk, regenerate: chatRegenerate, autoTitle: chatAutoTitle
    },
    providers: {
      register(name, impl) { PROVIDERS[name] = impl; },
      get(name) { return PROVIDERS[name] || null; },
      list() { return Object.keys(PROVIDERS).map(k => ({ name: k, label: PROVIDERS[k].label, available: !!(PROVIDERS[k].available && PROVIDERS[k].available()) })); },
      active: providersActive,
      probe(name) { const p = name ? PROVIDERS[name] : providersActive(); return p && p.probe ? p.probe() : Promise.resolve(false); },
      status: providersStatus
    }
  };
})();
