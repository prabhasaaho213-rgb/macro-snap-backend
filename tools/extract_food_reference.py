"""Extract the small, public-domain USDA SR Legacy reference used by MacroSnap.

Usage: python tools/extract_food_reference.py /path/to/USDA-archive.zip
The full archive is intentionally not shipped. See docs/AI_COST_EFFICIENCY.md.
"""
import csv
import hashlib
import io
import json
import pathlib
import sys
import zipfile

SHA256 = 'b80817294b8850530aaedf2e515c02593b1824f763a0ff356e5c2081643e6fd0'
IDS = {
    'rice': 168878, 'brown_rice': 169704, 'quinoa': 168917, 'lentils': 172421,
    'chickpeas': 173757, 'kidney_beans': 175194, 'black_beans': 173735,
    'chicken': 171477, 'salmon': 171998, 'egg': 173424, 'tofu': 172475,
    'soybeans': 169283, 'yogurt': 170894, 'milk': 170872, 'whole_milk': 171265,
    'oats': 173905, 'bread': 172688, 'potato': 170440, 'broccoli': 169967,
    'carrot': 170394, 'spinach': 168463, 'peas': 170420, 'banana': 173944,
    'apple': 171688, 'peanut_butter': 172470, 'walnuts': 170187,
    'olive_oil': 171413, 'avocado': 171705,
}
NUTRIENTS = {'calories': 1008, 'protein': 1003, 'carbs': 1005,
             'fat': 1004, 'fiber': 1079, 'sugar': 2000}


def main():
    archive = pathlib.Path(sys.argv[1])
    if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
        raise SystemExit('Unexpected USDA archive checksum')
    with zipfile.ZipFile(archive) as z:
        def rows(name):
            member = next(n for n in z.namelist() if n.endswith('/' + name))
            with z.open(member) as f:
                yield from csv.DictReader(io.TextIOWrapper(f, encoding='utf-8-sig'))

        selected = set(IDS.values())
        names = {int(r['fdc_id']): r['description'] for r in rows('food.csv')
                 if int(r['fdc_id']) in selected}
        nutrients = {i: {} for i in selected}
        reverse = {v: k for k, v in NUTRIENTS.items()}
        for r in rows('food_nutrient.csv'):
            fid, nid = int(r['fdc_id']), int(r['nutrient_id'])
            if fid in selected and nid in reverse and r['amount']:
                nutrients[fid][reverse[nid]] = float(r['amount'])
        result = {}
        for key, fid in IDS.items():
            if fid not in names or not all(k in nutrients[fid] for k in ('calories', 'protein', 'carbs', 'fat')):
                raise SystemExit(f'Missing required nutrients for {key} ({fid})')
            result[key] = {'fdcId': fid, 'description': names[fid], 'per100g': nutrients[fid]}
    dest = pathlib.Path(__file__).resolve().parent.parent / 'data' / 'usda_sr_reference.json'
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
