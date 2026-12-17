// Чистка SVG от модели (только для режима svg()). Из гартикбота: svg_raster.js.
const W = 1516, H = 848;

// Первый <svg>...</svg> в ответе (модель любит оборачивать в ``` и болтовню).
function extractSvg(text) {
  const m = String(text || '').match(/<svg[\s>][\s\S]*<\/svg>/i);
  return m ? m[0] : null;
}

// Убирает скрипты/внешние ссылки, чинит типичные ошибки модели (дубль атрибута в теге, голый &),
// выставляет размер w x h.
function normalizeSvg(svg, w = W, h = H) {
  let s = String(svg || '')
    .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*')/gi, '')
    .replace(/(\s(?:xlink:)?href\s*=\s*)("|')\s*(?:https?:|javascript:)[^"']*\2/gi, '');
  s = s.replace(/<[a-zA-Z][^<>]*>/g, (tg) => {
    const seen = {};
    return tg.replace(/\s([\w:-]+)\s*=\s*("[^"]*"|'[^']*')/g, (all, name) => (seen[name] ? '' : ((seen[name] = 1), all)));
  }).replace(/&(?!#?\w+;)/g, '&amp;');
  const m = s.match(/<svg\b[^>]*>/i);
  if (!m) throw new Error('В ответе нет <svg>');
  const tag = m[0];
  const ow = (tag.match(/\swidth\s*=\s*["']?([\d.]+)/i) || [])[1];
  const oh = (tag.match(/\sheight\s*=\s*["']?([\d.]+)/i) || [])[1];
  let t = tag.replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  if (!/\sviewBox\s*=/i.test(t)) t = t.replace(/^<svg/i, `<svg viewBox="0 0 ${+ow || W} ${+oh || H}"`);
  if (!/\sxmlns\s*=/i.test(t)) t = t.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  t = t.replace(/^<svg/i, `<svg width="${w}" height="${h}"`);
  return s.replace(tag, t);
}

// SVG -> PNG (Buffer) в Node. Нужен пакет: npm i @resvg/resvg-js
function svgToPng(svg) {
  const { Resvg } = require('@resvg/resvg-js');
  return new Resvg(normalizeSvg(svg), { background: '#ffffff' }).render().asPng();
}

module.exports = { extractSvg, normalizeSvg, svgToPng, W, H };
