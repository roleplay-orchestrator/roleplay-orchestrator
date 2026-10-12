# Usage: python3 -I scripts/realm_extract.py data/realm/<id>/ ...  (see scripts/realm-fetch.sh)
# Extract card.json from a RisuRealm download (PNG with ccv3/chara tEXt chunk, or CHARX zip). Untrusted input:
# no code from it is executed; only the JSON text is written next to it.
import sys, struct, zlib, base64, json, zipfile, os
for d in sys.argv[1:]:
    raw = os.path.join(d, 'raw')
    data = open(raw, 'rb').read()
    out = None
    if data[:8] == b'\x89PNG\r\n\x1a\n':
        pos, chunks = 8, {}
        while pos < len(data):
            n = struct.unpack('>I', data[pos:pos+4])[0]; typ = data[pos+4:pos+8]; body = data[pos+8:pos+8+n]; pos += 12 + n
            if typ == b'tEXt':
                k, _, v = body.partition(b'\x00'); chunks[k.decode('latin1')] = v
            elif typ == b'zTXt':
                k, _, rest = body.partition(b'\x00'); chunks[k.decode('latin1')] = zlib.decompress(rest[1:])
            if typ == b'IEND': break
        for key in ('ccv3', 'chara'):
            if key in chunks:
                out = base64.b64decode(chunks[key]).decode('utf-8'); break
    elif zipfile.is_zipfile(raw):
        with zipfile.ZipFile(raw) as z:
            names = z.namelist()
            if 'card.json' in names: out = z.read('card.json').decode('utf-8')
            if 'module.risum' in names: open(os.path.join(d, 'module.risum'), 'wb').write(z.read('module.risum'))
    if out is None:
        print(d, 'NO CARD'); continue
    j = json.loads(out)
    json.dump(j, open(os.path.join(d, 'card.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    dd = j.get('data', j)
    book = (dd.get('character_book') or {}).get('entries') or []
    print(os.path.basename(d)[:8], j.get('spec'), '|', dd.get('name'), '| desc', len(dd.get('description') or ''), '| first', len(dd.get('first_mes') or ''), '| lore', len(book), '| sys', len(dd.get('system_prompt') or ''), '| post', len(dd.get('post_history_instructions') or ''), '| cbs', (dd.get('description') or '').count('{{') + (dd.get('first_mes') or '').count('{{'))
