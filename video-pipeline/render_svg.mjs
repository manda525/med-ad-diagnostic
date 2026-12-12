// SVG → PNG（1920x1080）。線に手描き風のゆらぎを付けてから書き出す。
// 使い方: node render_svg.mjs <svgフォルダ> <pngフォルダ> [ゆらぎの強さ]
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const [svgDir, pngDir, wobbleArg = '2.2'] = process.argv.slice(2);
if (!svgDir || !pngDir) {
  console.error('使い方: node render_svg.mjs <svgフォルダ> <pngフォルダ> [ゆらぎ]');
  process.exit(1);
}
const wobble = Number(wobbleArg);
mkdirSync(pngDir, { recursive: true });
const files = readdirSync(svgDir).filter((f) => f.endsWith('.svg')).sort();
if (!files.length) {
  console.error(`${svgDir} に SVG がありません`);
  process.exit(1);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
let i = 0;
for (const f of files) {
  i += 1;
  const svg = readFileSync(join(svgDir, f), 'utf8')
    .replace(/<\?xml[^>]*>/, '')
    .replace(/<svg\b/, '<svg style="width:1920px;height:1080px;display:block"');
  const filter = wobble > 0
    ? `<svg width="0" height="0" style="position:absolute"><filter id="w" x="-2%" y="-2%" width="104%" height="104%">
         <feTurbulence type="fractalNoise" baseFrequency="0.018" numOctaves="2" seed="${i}"/>
         <feDisplacementMap in="SourceGraphic" scale="${wobble * 2}" xChannelSelector="R" yChannelSelector="G"/>
       </filter></svg>`
    : '';
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;background:#fff}
      #c{width:1920px;height:1080px;${wobble > 0 ? 'filter:url(#w);' : ''}}
      svg text{font-family:"Liberation Sans","DejaVu Sans","IPAGothic","Noto Sans CJK JP",sans-serif}
    </style></head><body>${filter}<div id="c">${svg}</div></body></html>`;
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: join(pngDir, basename(f, '.svg') + '.png'), clip: { x: 0, y: 0, width: 1920, height: 1080 } });
  process.stdout.write(`\r${i}/${files.length} ${f}      `);
}
await browser.close();
console.log(`\n${files.length}枚 → ${pngDir}`);
