#!/usr/bin/env python3
"""Check data/forms/*.json against the database: every column (wide tables) or tag (EAV
tables of forms 5 and 6) that occurs in the data must be described by a dictionary cell, a
header field, a line-name tag or a placeholder. Cells that were never filed are listed for info.
Usage: python3 -I tools/forms/verify_against_db.py [psql connection args...]"""
import glob
import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def psql(sql):
    return subprocess.run(["psql", *sys.argv[1:], "-d", "fin_report_govua", "-Atc", sql],
                          capture_output=True, text=True, check=True).stdout.split("\n")


ok = True
for path in sorted(glob.glob(os.path.join(ROOT, "data", "forms", "*.json"))):
    f = json.load(open(path, encoding="utf-8"))
    eav = f["family"] in ("050", "060")
    if eav:
        found = {t.strip().lower() for t in psql(f"select distinct tag from {f['table']}") if t.strip()}
    else:
        found = {c for c in psql(f"select column_name from information_schema.columns where table_name='{f['table']}'") if c}
        found -= {"id", "filing_id", "extra_fields"}
    expected = set(f.get("header_fields", {}))
    for sec in f["sections"]:
        expected |= set(re.findall(r"\{([a-z0-9_]+)\}", sec["title"]))
        for c in sec.get("columns", f["columns"]):
            expected |= set(re.findall(r"\{([a-z0-9_]+)\}", c["name"]))
        for r in sec["rows"]:
            if "code" not in r:
                continue
            if r.get("name_tag"):
                expected.add(r["name_tag"])
            for c in sec.get("columns", f["columns"]):
                expected.add(c["tag"].replace("{code}", r["code"]).replace("{key}", r.get("key", r["code"])))
    undescribed, unused = sorted(found - expected), sorted(expected - found)
    ok &= not undescribed
    kind = "tags" if eav else "cols"
    print(f"{f['family']} {f['table']}: db {len(found)} {kind}, dictionary {len(expected)} -> {'OK' if not undescribed else 'UNDESCRIBED'}")
    if undescribed:
        print("   in DB, not in dictionary:", undescribed[:60])
    if unused and "-v" in sys.argv:
        print(f"   in dictionary, never filed ({len(unused)}):", unused[:20])
sys.exit(0 if ok else 1)
