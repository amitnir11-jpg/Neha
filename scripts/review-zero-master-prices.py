import csv, io, json, pathlib, re, collections
import openpyxl
folder=pathlib.Path('outputs/hmcl-master-20261106')
zeros=json.loads((folder/'zero-price-review.json').read_text(encoding='utf-8'))
keys={row['partNumber'] for row in zeros}
source=pathlib.Path(r'C:\Users\amita\Downloads\HMCL PART PRICE.csv')
raw=source.read_bytes()
text=raw.decode('utf-16') if raw[:2] in (b'\xff\xfe',b'\xfe\xff') else raw.decode('utf-8-sig')
rows=list(csv.DictReader(io.StringIO(text),delimiter='\t'))
def key(value): return re.sub(r'[\s*\-]','',str(value or '').strip('"').upper())
def price(value):
    try: return float(re.sub(r'(?i)rs\.|[₹,\s]','',str(value or '')))
    except ValueError: return None
lookup=collections.defaultdict(list)
for index,row in enumerate(rows,2):
    lookup[key(row.get('Part #'))].append({'partNumber':key(row.get('Part #')),'mrp':price(row.get('MRP')),'dlc':price(row.get('DLP')),'sourceRow':index})
exact=[]
for item in zeros:
    matches=[row for row in lookup.get(item['partNumber'],[]) if (row['mrp'] or 0)>0 and (row['dlc'] or 0)>0]
    if matches: exact.append({'part':item['partNumber'],'prices':matches})
books=[]
for name in ['Daksh_Part_Master_HMCL_Updated_2026-11-06.xlsx','Daksh_Complete_Part_Master_2026-11-06.xlsx']:
    file=source.parent/name
    if not file.exists(): continue
    workbook=openpyxl.load_workbook(file,read_only=True,data_only=True)
    sheet=workbook['Part Master']; iterator=sheet.iter_rows(values_only=True)
    header=next(iterator)
    positive=[]; count=0
    for values in iterator:
        row=dict(zip(header,values));count+=1
        part=key(row.get('Part Number'))
        if part in keys and (price(row.get('MRP')) or 0)>0 and (price(row.get('DLP') or row.get('DLC')) or 0)>0:
            positive.append({'partNumber':part,'mrp':price(row.get('MRP')),'dlc':price(row.get('DLP') or row.get('DLC'))})
    books.append({'file':name,'headers':header,'rows':count,'positiveMatches':positive})
result={'secondarySourceRows':len(rows),'positiveExactMatches':exact,'workbooks':books}
(folder/'zero-secondary-source-review.json').write_text(json.dumps(result,ensure_ascii=False),encoding='utf-8')
print(json.dumps(result,ensure_ascii=False))
