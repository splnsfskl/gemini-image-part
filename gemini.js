// Gemini: картинка по текстовому описанию. Вынуто из гартикбота (там это было в background.js расширения).
// Node 18+ (нужен встроенный fetch), зависимостей нет.
//
//   const { GeminiDrawer } = require('./gemini');
//   const g = new GeminiDrawer(process.env.GEMINI_KEY);
//   const { png } = await g.image('кот в скафандре ест пиццу на луне');   // Nano Banana, Buffer с PNG
//   const { svg } = await g.svg('кот в скафандре ест пиццу на луне');     // как в гартикботе: текстовая модель пишет SVG
//
// Что делает внутри:
// 1. Сам находит модели ключа (их имена часто меняются): GET /models, свежие первыми, стабильные раньше preview.
// 2. Хеджирование: шлёт запрос первой модели; если та упала или молчит дольше hedgeMs, параллельно стартует
//    следующую, и т.д. Первый годный ответ побеждает, остальные запросы обрываются. Всё вместе ограничено totalMs.
// 3. Запоминает: модель, ответившая последней, идёт первой; упавшая/тормозная уходит в конец на 15 мин;
//    упёршаяся в лимит (429) уходит в конец до сброса лимита (берётся retryDelay из ответа Google).
//
// Ключ никуда не логируется. Состояние (какая модель хорошая/плохая) хранится в памяти объекта.

const API = 'https://generativelanguage.googleapis.com/v1beta/';
const { PROMPT_SIMPLE, PROMPT_ART } = require('./prompts');
const { extractSvg } = require('./svg');

const ver = (n) => { const m = n.match(/gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };
const rank = (n) => ver(n) * 100 - (/lite/.test(n) ? 50 : 0) - (/preview/.test(n) ? 1 : 0) - (/-\d{3,}$|-\d{2}-\d{4}$/.test(n) ? 0.5 : 0);

class GeminiDrawer {
  constructor(key, opts = {}) {
    if (!key) throw new Error('Нужен ключ Gemini (aistudio.google.com → Get API key)');
    this.key = key;
    this.hedgeMs = opts.hedgeMs ?? 8000;     // через сколько молчания стартовать следующую модель
    this.totalMs = opts.totalMs ?? 55000;    // общий потолок на один рисунок
    this.maxModels = opts.maxModels ?? 8;
    this.allowPro = opts.allowPro ?? false; // Nano Banana Pro (gemini-*-pro-image) заметно дороже — по умолчанию выключена
    this.models = { text: null, image: null };
    this.lastOk = { text: null, image: null };
    this.benched = {};                       // модель -> до какого времени (ms) она в конце очереди
  }

  async _fetch(path, body, signal) {
    return fetch(API + path, {
      method: body ? 'POST' : 'GET', signal,
      headers: Object.assign({ 'x-goog-api-key': this.key }, body ? { 'content-type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  // kind 'text' — обычные Flash (пишут SVG), 'image' — модели картинок (Nano Banana = gemini-*-flash-image*)
  async listModels(kind) {
    if (this.models[kind]) return this.models[kind];
    const r = await this._fetch('models?pageSize=1000', null, AbortSignal.timeout(20000));
    if ([400, 401, 403].includes(r.status)) throw new Error('Gemini: ключ не подходит');
    if (!r.ok) throw new Error('Gemini: не удалось получить список моделей (HTTP ' + r.status + ')');
    const j = await r.json();
    let names = (j.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''));
    names = kind === 'image'
      ? names.filter((n) => /^gemini-.*image/.test(n) && (this.allowPro || !/pro/.test(n)))
      : names.filter((n) => /^gemini-[\d.]+-flash/.test(n) && !/(image|tts|audio|live|embed|vision|exp)/.test(n));
    names.sort((a, b) => rank(b) - rank(a));
    if (!names.length) throw new Error('Gemini: у этого ключа нет подходящих моделей (' + kind + ')');
    return (this.models[kind] = names.slice(0, this.maxModels));
  }

  // Один запрос к одной модели. parse(candidate) -> результат или null.
  async _try(model, body, parse, signal) {
    let r, j;
    try { r = await this._fetch('models/' + model + ':generateContent', body, signal); }
    catch (e) { return { model, err: e.name === 'AbortError' || e.name === 'TimeoutError' ? 'timeout' : 'network', soft: true }; }
    try { j = await r.json(); } catch (e) { return { model, err: 'bad json', soft: true }; }
    const msg = j?.error?.message ? String(j.error.message) : '';
    if (!r.ok) {
      const ri = (j?.error?.details || []).find((d) => d && d.retryDelay);
      return { model, status: r.status, msg, retryMs: ri ? parseFloat(ri.retryDelay) * 1000 : 0,
        err: msg.slice(0, 160) || 'HTTP ' + r.status, fatal: r.status === 400 && /api key/i.test(msg) };
    }
    const cand = j?.candidates?.[0];
    if (!cand) return { model, err: 'refused' };
    const out = parse(cand);
    if (!out) return { model, err: cand.finishReason === 'SAFETY' ? 'refused' : cand.finishReason === 'MAX_TOKENS' ? 'too long' : 'empty' };
    return Object.assign({ model, ok: true, usage: j.usageMetadata }, out);
  }

  // Хеджированный забег по моделям. makeBody(model, retry) -> тело запроса (retry=true после 400 про thinking).
  async _race(kind, makeBody, parse) {
    const all = await this.listModels(kind), t0 = Date.now();
    const score = (m) => (m === this.lastOk[kind] ? -1 : 0) + ((this.benched[m] || 0) > t0 ? 10 : 0);
    const queue = all.map((m, i) => [m, i]).sort((a, b) => score(a[0]) - score(b[0]) || a[1] - b[1]).map((x) => x[0]);
    const ac = new AbortController(), killer = setTimeout(() => ac.abort(), this.totalMs);
    const tries = [], started = {};
    const attempt = async (model) => {
      let r = await this._try(model, makeBody(model, false), parse, ac.signal);
      if (r.status === 400 && /think/i.test(r.msg || '')) r = await this._try(model, makeBody(model, true), parse, ac.signal);
      return r;
    };
    try {
      const result = await new Promise((resolve) => {
        let running = 0, done = false, hedge = null;
        const launch = () => {
          clearTimeout(hedge);
          if (done) return;
          if (!queue.length || Date.now() - t0 > this.totalMs - 10000) { if (!running) { done = true; resolve(null); } return; }
          const model = queue.shift(), ts = Date.now();
          running++; started[model] = ts;
          attempt(model).then((r) => {
            running--;
            tries.push(model.replace(/^gemini-/, '') + ':' + (r.ok ? 'ok' : done ? 'cancelled' : r.status || r.err) + ':' + Math.round((Date.now() - ts) / 1000) + 's');
            if (done) return;
            if (r.ok || r.fatal) { done = true; resolve(r); return; }
            if (r.status === 429) this.benched[model] = Date.now() + Math.min(r.retryMs || 60000, 24 * 3600000);
            else if (r.status >= 500 || r.soft) this.benched[model] = Date.now() + 15 * 60000;
            launch();
          });
          hedge = setTimeout(launch, this.hedgeMs);
        };
        launch();
      });
      if (result?.fatal) throw new Error('Gemini: ключ не подходит');
      if (result?.ok) {
        delete this.benched[result.model];
        for (const m in started) if (m !== result.model && Date.now() - started[m] > this.hedgeMs) this.benched[m] = Date.now() + 15 * 60000;
        this.lastOk[kind] = result.model;
        return Object.assign(result, { tries });
      }
      const why = tries.join(', ');
      if (/:429:/.test(why) && !/:(5\d\d|timeout):/.test(why)) throw new Error('Gemini: лимит исчерпан (' + why + ')');
      throw new Error('Gemini перегружен или не ответил, попробуйте ещё раз (' + (why || 'нет моделей') + ')');
    } finally { clearTimeout(killer); ac.abort(); }
  }

  // ---- Nano Banana: сразу PNG ----
  // Бесплатный ключ AI Studio картинки НЕ даёт (лимит 0) — нужен ключ с включённой оплатой.
  async image(description, { aspectRatio = '16:9', style = '' } = {}) {
    const desc = String(description || '').trim().slice(0, 2000);
    if (!desc) throw new Error('Опишите, что нарисовать');
    const prompt = (style ? style + '\n\n' : '') + desc;
    const r = await this._race('image',
      (model, plain) => ({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: plain ? { responseModalities: ['IMAGE'] } : { responseModalities: ['IMAGE'], imageConfig: { aspectRatio } },
      }),
      (cand) => {
        const p = (cand.content?.parts || []).find((x) => x.inlineData?.data);
        return p ? { png: Buffer.from(p.inlineData.data, 'base64'), mime: p.inlineData.mimeType } : null;
      });
    return { png: r.png, mime: r.mime, model: r.model, tries: r.tries };
  }

  // ---- Как в гартикботе: текстовая Flash пишет SVG (работает на бесплатном ключе, ~20 запросов/день НА МОДЕЛЬ) ----
  // style: 'art' (мультяшный) или 'simple'. Думание ставится на low, иначе модели думают 30-60 с.
  async svg(description, { style = 'art' } = {}) {
    const desc = String(description || '').trim().slice(0, 2000);
    if (!desc) throw new Error('Опишите, что нарисовать');
    const prompt = (style === 'simple' ? PROMPT_SIMPLE : PROMPT_ART).split('{DESC}').join(desc);
    const r = await this._race('text',
      (model, noThink) => ({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: Object.assign({ maxOutputTokens: 16000, temperature: 0.6 }, noThink ? {} : { thinkingConfig: { thinkingLevel: 'low' } }),
      }),
      (cand) => {
        const text = (cand.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('\n');
        const svg = extractSvg(text);
        return svg ? { svg } : null;
      });
    return { svg: r.svg, model: r.model, tries: r.tries };
  }
}

module.exports = { GeminiDrawer };
