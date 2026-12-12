import { createTranslator, resolveLocale } from '../web/i18n.mjs';
import { focusExcerpts } from './reading.mjs';

const escape = value => String(value)
  .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');

export function renderReviewPage(review, language, {form = false, message, link, linkLabel, refresh = false, notes = {}, outcomes = []} = {}) {
  const lang = resolveLocale(language);
  const translate = createTranslator(lang);
  const msg = key => escape(translate(key));
  const units = new Map(review.units.map(unit=>[unit.id,unit]));
  const navigation = review.blocks.map((block,index)=>
    `<li><a href="#block-${index + 1}">${escape(block.title)}</a></li>`).join('');
  const blocks = review.blocks.map((block,index)=>{
    const changes = block.unitIds.map(id=>units.get(id));
    const excerpts = focusExcerpts(changes,block).map(range=>
      `<figure><figcaption>${escape(range.file)} · ${msg(range.side === 'old' ? 'Before' : 'After')} · ${range.startLine}–${range.endLine}</figcaption><pre><code>${range.rows.map(row=>{
        const marker = row.type === 'addition' ? '+' : row.type === 'deletion' ? '-' : ' ';
        return `<span class="${row.type}">${marker} ${escape(row.text)}</span>`;
      }).join('\n')}</code></pre></figure>`).join('');
    const patches = changes.map(unit=>
      `<figure><figcaption>${escape(unit.file)} · ${escape(unit.stage)}</figcaption><pre><code>${escape(unit.patch)}</code></pre></figure>`).join('');
    return `<details id="block-${index + 1}"${index === 0 ? ' open' : ''}>
<summary>${escape(block.title)}</summary>
<p>${escape(block.comment)}</p>
${excerpts}
${excerpts ? `<details><summary>${msg('Full patches')}</summary>${patches}</details>` : patches}
${outcomes.filter(row=>row.blockId===block.id).map(row=>
  `<blockquote>${escape(row.text)}</blockquote><p><strong>${msg(row.state==='addressed' ? 'Addressed' : 'Not applied')}</strong> · ${escape(row.note)}</p>`).join('')}
${form ? `<label>${msg('Instruction for this block')}<textarea form="submit-review" name="${escape(block.id)}" maxlength="8000" rows="2">${escape(notes[block.id] ?? '')}</textarea></label>` : ''}
</details>`;
  }).join('\n');
  return `<!doctype html>
<html lang="${lang}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${form ? "'self'" : "'none'"}">
${refresh ? '<meta http-equiv="refresh" content="5">' : ''}
<meta name="referrer" content="${form ? 'same-origin' : 'no-referrer'}">
<title>${msg('Review saved changes')}</title>
<style>
html{color-scheme:light dark}body{max-width:64rem;margin:auto;padding:clamp(1rem,4vw,3rem);font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
h1{line-height:1.2}nav{margin:1.5rem 0}details{border:1px solid GrayText;border-radius:.5rem;padding:.8rem 1rem;margin:.75rem 0;scroll-margin-top:1rem}
summary{cursor:pointer;font-weight:650}details:target{outline:2px solid LinkText;outline-offset:3px}
figure{margin:1rem 0}figcaption,small{font-size:.875rem}pre{overflow:auto;background:color-mix(in srgb,CanvasText 7%,Canvas);padding:1rem;border-radius:.35rem;tab-size:4}
.addition{background:color-mix(in srgb,#25a45c 20%,transparent)}.deletion{background:color-mix(in srgb,#e45252 20%,transparent)}
textarea{display:block;box-sizing:border-box;width:100%;margin:.4rem 0;font:inherit}label{display:block;margin-top:1rem}button{font:inherit;padding:.45rem 1rem;cursor:pointer}
</style>
<main>
<h1>${escape(review.task.text) || msg('Review saved changes')}</h1>
<p>${escape(review.summary)}</p>
<p><small>${msg(message ?? 'Saved code snapshot. Reply in the original chat to request a change.')}</small></p>
${link ? `<p><a href="${escape(link)}">${msg(linkLabel)}</a></p>` : ''}
<nav aria-label="${msg('Navigate code blocks')}"><ol>${navigation}</ol></nav>
${blocks}
${form ? `<form id="submit-review" method="post"><button type="submit">${msg('Finish review')}</button></form>` : ''}
<small>${msg('Review version')} · <code>${escape(review.id)}</code></small>
</main>
</html>\n`;
}
