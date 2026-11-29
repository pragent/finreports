#!/usr/bin/env python3
"""Check data/forms/*.json against the real lineitems_* columns: every DB column must be
described by a dictionary line + column, and every dictionary cell should exist in the DB.
Usage: python3 -I tools/forms/verify_against_db.py [psql connection args...]"""
import glob, json, os, re, subprocess, sys
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ok = True
for path in sorted(glob.glob(os.path.join(ROOT, "data", "forms", "*.json"))):
    f = json.load(open(path, encoding="utf-8"))
    cols = set(subprocess.run(["psql", *sys.argv[1:], "-d", "fin_report_govua", "-Atc",
        f"select column_name from information_schema.columns where table_name='{f['table']}'"],
        capture_output=True, text=True, check=True).stdout.split())
    cols -= {"id", "filing_id", "extra_fields"}
    expected = set(f.get("header_fields", {}))
    for sec in f["sections"]:
        for r in sec["rows"]:
            if "code" in r:
                for c in sec.get("columns", f["columns"]):
                    expected.add(c["tag"].format(code=r["code"]))
    extra_db, missing_db = sorted(cols - expected), sorted(expected - cols)
    status = "OK" if not extra_db else "UNDESCRIBED DB COLUMNS"
    ok &= not extra_db
    print(f"{f['family']} {f['table']}: db {len(cols)} cols, dictionary {len(expected)} cells -> {status}")
    if extra_db: print("   in DB, not in dictionary:", extra_db[:40])
    if missing_db: print(f"   in dictionary, never filed ({len(missing_db)}):", missing_db[:15], "..." if len(missing_db) > 15 else "")
sys.exit(0 if ok else 1)
