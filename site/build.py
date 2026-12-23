"""Copies this page into the portfolio with a content hash in every file name (the site caches files for a long time).
Usage: python build.py <portfolio folder> <folder with the images> <installer .exe>
Files from an earlier build stay until you remove them."""
import hashlib, os, re, sys
here = os.path.dirname(os.path.abspath(__file__))
portfolio, media, installer = sys.argv[1], sys.argv[2], sys.argv[3]
out = os.path.join(portfolio, 'public', 'moondrive')
files = {}
for name in ['icon.svg', 'graph.webp', 'treemap.webp', 'organize.webp', 'og.jpg']:
    with open(os.path.join(media, name), 'rb') as f:
        files[name] = f.read()
for name in ['site.css', 'site.js']:
    with open(os.path.join(here, name), 'rb') as f:
        files[name] = f.read()
size = '%.1f MB' % (os.path.getsize(installer) / 1048576)
os.makedirs(out, exist_ok=True)

def put(match):
    name = match[1]
    if name == 'size':
        return size
    stem, ext = name.rsplit('.', 1)
    hashed = f'{stem}.{hashlib.sha256(files[name]).hexdigest()[:10]}.{ext}'
    with open(os.path.join(out, hashed), 'wb') as f:
        f.write(files[name])
    return '/moondrive/' + hashed

os.makedirs(os.path.join(out, 'privacy'), exist_ok=True)
for page, target in [('index.html', 'index.html'), ('privacy.html', 'privacy/index.html')]:
    with open(os.path.join(here, page), encoding='utf-8') as f:
        html = f.read()
    with open(os.path.join(out, target), 'w', encoding='utf-8', newline='\n') as f:
        f.write(re.sub(r'\{\{([\w.]+)\}\}', put, html))
print(sorted(os.listdir(out)))
