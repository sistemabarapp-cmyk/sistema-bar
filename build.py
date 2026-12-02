#!/usr/bin/env python3
"""Genera index.html (español) y en/index.html (inglés) a partir de src/template.html e i18n.js.
Uso: python3 build.py   (correlo cada vez que cambies la plantilla o los textos)."""
import html, json, re, pathlib
ROOT = pathlib.Path(__file__).parent
src = (ROOT / 'src/template.html').read_text(encoding='utf-8')
raw = (ROOT / 'i18n.js').read_text(encoding='utf-8')
I18N = json.loads(raw[raw.index('{'):raw.rstrip().rstrip(';').rindex('}') + 1])

import hashlib
# Versión de los archivos: cambia sola cuando cambian, así los navegadores no usan copias viejas.
V = hashlib.sha1(b''.join((ROOT / f).read_bytes() for f in ['style.css', 'app.js', 'i18n.js', 'config.js', 'icon.svg', 'src/template.html'])).hexdigest()[:8]

PAGES = {
    'es': dict(htmlLang='es', out='index.html', root='./', url='https://sistemabar.com.ar/', og="og.jpg", privAnchor='', langPath='', otherHref='en/', otherLang='en'),
    'en': dict(htmlLang='en', out='en/index.html', root='../', url='https://sistemabar.com.ar/en/', og="og-en.jpg", privAnchor='#english', langPath='en/', otherHref='../', otherLang='es'),
    'uk': dict(htmlLang='en-GB', out='uk/index.html', root='../', url='https://sistemabar.com.ar/uk/', og="og-uk.jpg", privAnchor='#english', langPath='uk/', otherHref='../', otherLang='es'),
    'us': dict(htmlLang='en-US', out='us/index.html', root='../', url='https://sistemabar.com.ar/us/', og="og-us.jpg", privAnchor='#english', langPath='us/', otherHref='../', otherLang='es'),
}
for lang, cfg in PAGES.items():
    d = I18N[lang]
    def sub(m):
        key = m.group(1)
        if key == 'dict': return lang
        if key == 'v': return V
        if key in cfg: return cfg[key]
        if key == 'ticker':
            items = ''.join(f'<span>{html.escape(x)}</span>' for x in d['ticker'])
            return items + items  # dos veces para que el loop no tenga cortes
        if key.startswith('json:'): return json.dumps(d[key[5:]], ensure_ascii=False)
        if key not in d: raise KeyError(f'Falta la clave "{key}" en {lang}')
        return html.escape(d[key], quote=True)
    out = re.sub(r'\{\{([\w.:]+)\}\}', sub, src)
    dest = ROOT / cfg['out']
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(out, encoding='utf-8')
    print('ok', dest.relative_to(ROOT))
