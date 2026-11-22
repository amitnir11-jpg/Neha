import csv, json, sys, pathlib, collections, hashlib, io
from decimal import Decimal, InvalidOperation

source = pathlib.Path(sys.argv[1])
destination = pathlib.Path(sys.argv[2])
raw = source.read_bytes()
if raw.startswith((b'\xff\xfe', b'\xfe\xff')):
    text, encoding = raw.decode('utf-16'), 'utf-16'
else:
    try:
        text, encoding = raw.decode('utf-8-sig'), 'utf-8-sig'
    except UnicodeDecodeError:
        text, encoding = raw.decode('cp1252'), 'cp1252'
reader = csv.DictReader(io.StringIO(text), delimiter='\t')
rows, invalid = [], []
def price(value):
    value = value.strip().replace('Rs.', '').replace('₹', '').replace(',', '').strip()
    if not value:
        return None
    number = Decimal(value)
    if not number.is_finite() or number < 0:
        raise ValueError('Invalid or negative price')
    return float(number)
for number, row in enumerate(reader, 2):
    if not any(str(v or '').strip() for v in row.values()):
        continue
    try:
        if None in row:
            raise ValueError('Unexpected extra columns')
        item = {key: str(value or '').strip() for key, value in row.items()}
        item['sourceRow'] = number
        item['partNumber'] = item['Part #'].strip('"').strip().upper()
        sku = item['SKU']
        suffix = '-' + item['partNumber']
        description = sku[:-len(suffix)] if sku.upper().endswith(suffix) else sku
        item['description'] = description.strip('"').strip()
        item['mrp'] = price(item['MRP'])
        item['dlc'] = price(item['DLP'])
        item['sellingPrice'] = price(item['Selling Price'])
        if not item['partNumber'] or not item['description'] or item['mrp'] is None or item['dlc'] is None:
            raise ValueError('Missing part, description, MRP or DLP')
        rows.append(item)
    except (ValueError, InvalidOperation) as error:
        invalid.append({'sourceRow': number, 'reason': str(error), 'raw': row})
by_part = collections.defaultdict(list)
for row in rows:
    by_part[row['partNumber']].append(row)
duplicates = {part: entries for part, entries in by_part.items() if len(entries) > 1}
conflicts = {part: entries for part, entries in duplicates.items() if len({json.dumps({k:v for k,v in row.items() if k != 'sourceRow'}, sort_keys=True) for row in entries}) > 1}
result = {'source': str(source), 'sha256': hashlib.sha256(raw).hexdigest(), 'encoding': encoding,
          'headers': reader.fieldnames, 'rows': rows, 'invalid': invalid, 'conflicts': conflicts}
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
print(json.dumps({'rows': len(rows), 'uniqueParts': len(by_part), 'invalidRows': len(invalid),
                  'duplicateParts': len(duplicates), 'conflictingParts': len(conflicts),
                  'nonblankFields': {key:sum(bool(row.get(key)) for row in rows) for key in reader.fieldnames},
                  'zeroMRP':sum(row['mrp'] == 0 for row in rows), 'zeroDLP':sum(row['dlc'] == 0 for row in rows),
                  'samples': [{k:row[k] for k in ['sourceRow','partNumber','description','mrp','dlc','sellingPrice','Model','Variant','HSN','Effective To']} for row in rows[:3]]}, ensure_ascii=False))
