// node example.js "кот в скафандре ест пиццу на луне"         -> out.png через Nano Banana
// node example.js --svg "кот в скафандре ест пиццу на луне"   -> out.svg (+ out.png, если стоит @resvg/resvg-js)
// Ключ: GEMINI_KEY=... в окружении.
const fs = require('fs');
const { GeminiDrawer } = require('./gemini');

(async () => {
  const args = process.argv.slice(2), svgMode = args[0] === '--svg';
  const desc = (svgMode ? args.slice(1) : args).join(' ');
  const g = new GeminiDrawer(process.env.GEMINI_KEY);
  if (svgMode) {
    const { svg, model, tries } = await g.svg(desc);
    fs.writeFileSync('out.svg', svg);
    try { fs.writeFileSync('out.png', require('./svg').svgToPng(svg)); } catch (e) { console.log('PNG пропущен:', e.message); }
    console.log('готово:', model, tries.join(', '));
  } else {
    const { png, model, tries } = await g.image(desc);
    fs.writeFileSync('out.png', png);
    console.log('готово:', model, tries.join(', '));
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
