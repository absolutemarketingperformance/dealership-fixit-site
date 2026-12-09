#!/usr/bin/env bash
# Inlines _head.html into every page's <!--HEAD--> marker, adds per-page canonical + og:title/description,
# and generates robots.txt and sitemap.xml. Output goes to ./dist (what gets deployed).
set -e
cd "$(dirname "$0")"
rm -rf dist && mkdir -p dist
cp -r assets vercel.json dist/   # api/ stays at the repo root; Vercel runs it from there
python3 - <<'PY'
import re, glob, html, datetime, os
SITE = "https://dealershipfixit.com"
head = open("_head.html").read()
GTM = os.environ.get("GTM_CONTAINER_ID", "").strip()
gtm_head = f"""<script>window.dataLayer=window.dataLayer||[];</script>
<script>(function(w,d,s,l,i){{w[l]=w[l]||[];w[l].push({{'gtm.start':new Date().getTime(),event:'gtm.js'}});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);}})(window,document,'script','dataLayer','{GTM}');</script>""" if GTM else "<script>window.dataLayer=window.dataLayer||[];</script>"
gtm_body = f'<noscript><iframe src="https://www.googletagmanager.com/ns.html?id={GTM}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>' if GTM else ""
head = head.replace("<!--GTM-->", gtm_head)
NOINDEX = {"404.html", "links.html"}
urls = []
os.makedirs("dist/news", exist_ok=True)
for src in sorted(glob.glob("*.html") + glob.glob("news/*.html")):
    if src.startswith("_"): continue
    s = open(src).read()
    slug = "" if src == "index.html" else ("news" if src == "news/index.html" else src[:-5])
    url = f"{SITE}/{slug}"
    title = re.search(r"<title>(.*?)</title>", s, re.S)
    desc = re.search(r'<meta name="description" content="(.*?)"', s, re.S)
    extra = [f'<link rel="canonical" href="{url}">']
    if title: extra.append(f'<meta property="og:title" content="{html.escape(html.unescape(title.group(1).strip()), quote=True)}">')
    if desc: extra.append(f'<meta property="og:description" content="{desc.group(1)}">')
    extra.append(f'<meta property="og:url" content="{url}">')
    if src in NOINDEX: extra.append('<meta name="robots" content="noindex,follow">')
    else: urls.append(url)
    out = s.replace("<!--HEAD-->", head + "\n" + "\n".join(extra))
    if gtm_body: out = out.replace("<body>", "<body>\n" + gtm_body, 1)
    if src.startswith("news/") and src != "news/index.html":
        out = out.replace('<meta property="og:type" content="website">', '<meta property="og:type" content="article">')
    open(f"dist/{src}", "w").write(out)
today = datetime.date.today().isoformat()
open("dist/sitemap.xml", "w").write('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    "".join(f"  <url><loc>{u}</loc><lastmod>{today}</lastmod><changefreq>{'daily' if u.endswith(('.com/', '/episodes', '/market', '/news')) else 'monthly'}</changefreq></url>\n" for u in urls) + "</urlset>\n")
open("dist/robots.txt", "w").write(f"User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: {SITE}/sitemap.xml\n")
print(f"GTM: {GTM or 'off'}")
print(f"built {len(urls)} indexable pages, sitemap and robots.txt into dist/")
PY
