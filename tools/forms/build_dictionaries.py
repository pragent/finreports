#!/usr/bin/env python3
"""Build data/forms/*.json — line dictionaries of the financial-statement forms.

Sources (official texts on zakon.rada.gov.ua):
  * НП(С)БО 1, наказ Мінфіну №73 від 07.02.2013 (z0336-13): forms 1, 2, 3, 3-н, 4 (додаток 1)
    and the list of additional articles (додаток 3) for lines that companies add when material.
  * НП(С)БО 25, наказ Мінфіну №39 від 25.02.2000 (z0161-00), додаток 1: form 1-м / 2-м.
  * Form 1-мс / 2-мс is NOT generated: ДПС files it in an edition that differs from the current
    law text, so it is transcribed from ДПС's own field description (data.gov.ua
    "opis_strukturi_poliv", f1ms_2ms.pdf) in tools/forms/micro_1ms_2ms.json.

Usage (stdlib only; downloads into a temp dir, writes into data/forms/):
  python3 -I tools/forms/build_dictionaries.py [--src DIR_WITH_DOWNLOADS]
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from html.parser import HTMLParser

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, "data", "forms")
UA = "Mozilla/5.0 (finreports form-dictionary builder)"

URL_NPSBO1 = "https://zakon.rada.gov.ua/laws/show/z0336-13/print"
URL_SMALL = "https://zakon.rada.gov.ua/laws/file/text/93/f54642n230.doc"


class Tables(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables, self.stack, self.cell, self.row = [], [], None, None

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self.stack.append([])
        elif tag == "tr" and self.stack:
            self.row = []
        elif tag in ("td", "th") and self.row is not None:
            self.cell = []
        elif tag == "br" and self.cell is not None:
            self.cell.append(" ")

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None and self.row is not None:
            self.row.append(re.sub(r"\s+", " ", "".join(self.cell)).strip())
            self.cell = None
        elif tag == "tr" and self.row is not None and self.stack:
            self.stack[-1].append(self.row)
            self.row = None
        elif tag == "table" and self.stack:
            self.tables.append(self.stack.pop())

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)


def tables_of(html):
    p = Tables()
    p.feed(html)
    return p.tables


def fetch(url, path):
    if not os.path.exists(path):
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=60) as r, open(path, "wb") as f:
            f.write(r.read())
    return path


CODE = re.compile(r"^\d{4}$")
SECTION = re.compile(r"^(I{1,3}|IV|V|І{1,3}|ІV|IІ|IІІ|ІІ|ІІІ)\.\s")
TOTAL = re.compile(r"^(Усього|Разом|Баланс$|Чистий рух|Чистий фінансовий|Чистий прибуток|Залишок (коштів )?на |Скоригований|Сукупний дохід)", re.I)


def find_table(tables, header_start, after=0):
    for i in range(after, len(tables)):
        t = tables[i]
        if t and t[0] and t[0][0].startswith(header_start):
            return i
    raise ValueError(f"table starting with {header_start!r} not found")


def rows_from(table, value_cols):
    """[(name, code|None, negative)] from a law table; skips header and column-number rows."""
    body = [r for r in table[1:] if r and not all(c in ("", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10") for c in r)]
    out = []
    for i, r in enumerate(body):
        name = r[0].strip()
        code = next((c for c in r[1:2] if CODE.match(c)), None)
        if not name and not code:
            continue
        # merged-cell artefact: a section heading row that repeats the code of the next line
        if code and SECTION.match(name) and any(code in later[1:2] for later in body[i + 1:]):
            code = None
        negative = any("(" in c for c in r[2:2 + value_cols])
        out.append((name, code, negative))
    return out


def level_of(code):
    return 0 if int(code) % 5 == 0 else 1


def build_rows(raw, extras=None, bounded=True):
    """Dictionary rows from law rows; additional articles (додаток 3) within the code range of
    this section are inserted right after the line with the nearest lower code."""
    rows = []
    prefix = ""
    prev_full = ""
    for name, code, negative in raw:
        if not code:
            rows.append({"heading": True, "name": name})
            prefix, prev_full = "", ""
            continue
        if name[:1].islower():
            if name.startswith(("у тому числі", "в тому числі")):
                full = f"{prev_full}, {name}"
            else:
                full = f"{prefix}: {name}" if prefix else name
        else:
            full = name
            prefix = name.split(":")[0].strip() if ":" in name else name
        prev_full = full
        rows.append(make_row(code, name, negative, extra=False, full=full))
    coded = [r["code"] for r in rows if "code" in r]
    if not coded or not extras:
        return rows
    lo, hi = min(coded), max(coded)
    have = set(coded)
    for x in sorted((c for c in extras if (lo < c < hi or not bounded) and c not in have), reverse=True):
        best = max((i for i, r in enumerate(rows) if r.get("code", "9999") < x), key=lambda i: rows[i]["code"])
        j = best + 1
        # keep after rows already inserted for codes between rows[best] and x
        while j < len(rows) and "code" in rows[j] and rows[best]["code"] < rows[j]["code"] < x:
            j += 1
        rows.insert(j, make_row(x, extras[x], False, extra=True, full=None))
    return rows


def make_row(code, name, negative, extra, full):
    row = {"code": code, "name": name, "level": level_of(code)}
    if full and full != name:
        row["full_name"] = full
    if negative:
        row["negative"] = True
    if TOTAL.match(name) and "на одну" not in name:
        row["total"] = True
    if extra:
        row["additional"] = True  # from додаток 3 (additional article), not printed on the blank form
    return row


def main():
    src = sys.argv[sys.argv.index("--src") + 1] if "--src" in sys.argv else tempfile.mkdtemp(prefix="forms-")
    os.makedirs(OUT, exist_ok=True)
    law = open(fetch(URL_NPSBO1, os.path.join(src, "z0336-13.html")), encoding="utf-8").read()
    t = tables_of(law)

    # Додаток 3: additional articles, code -> name (codes are unique across forms)
    app3_idx = max(i for i, tb in enumerate(t) if tb and tb[0][:2] == ["Статті", "Код рядка"])
    extras = {}
    for r in t[app3_idx]:
        code = next((c for c in r if CODE.match(c)), None)
        if code:
            extras[code] = r[0]

    def pick(prefix_digit):
        return {c: n for c, n in extras.items() if c.startswith(prefix_digit)}

    src1 = "НП(С)БО 1, наказ Мінфіну №73 від 07.02.2013, додатки 1 і 3 (zakon.rada.gov.ua/laws/show/z0336-13)"
    forms = []

    i_a = find_table(t, "Актив")
    i_p = find_table(t, "Пасив", i_a)
    ex1 = pick("1")
    forms.append({
        "family": "001", "table": "lineitems_s0100115", "form": "Форма № 1", "dkud": "1801001",
        "title": "Баланс (Звіт про фінансовий стан)", "period_label": "на", "source": src1,
        "columns": [{"col": "3", "tag": "a{code}", "name": "На початок звітного періоду"},
                    {"col": "4", "tag": "b{code}", "name": "На кінець звітного періоду"}],
        "sections": [
            {"title": "Актив", "rows": build_rows(rows_from(t[i_a], 2), {c: n for c, n in ex1.items() if c < "1300"})},
            {"title": "Пасив", "rows": build_rows(rows_from(t[i_p], 2), {c: n for c, n in ex1.items() if c > "1300"})},
        ],
    })

    i2 = find_table(t, "Стаття", i_p)
    ex2 = pick("2")
    sections2 = []
    titles2 = ["I. Фінансові результати", "II. Сукупний дохід", "III. Елементи операційних витрат", "IV. Розрахунок показників прибутковості акцій"]
    for k, title in enumerate(titles2):
        tb = t[i2 + k]
        raw = rows_from(tb, 2)
        sections2.append({"title": title, "rows": build_rows(raw, ex2)})
    forms.append({
        "family": "002", "table": "lineitems_s0100215", "form": "Форма № 2", "dkud": "1801003",
        "title": "Звіт про фінансові результати (Звіт про сукупний дохід)", "period_label": "за", "source": src1,
        "columns": [{"col": "3", "tag": "a{code}", "name": "За звітний період"},
                    {"col": "4", "tag": "b{code}", "name": "За аналогічний період попереднього року"}],
        "sections": sections2,
    })

    i3 = find_table(t, "Стаття", i2 + 4)
    forms.append({
        "family": "003", "table": "lineitems_s0100311", "form": "Форма № 3", "dkud": "1801004",
        "title": "Звіт про рух грошових коштів (за прямим методом)", "period_label": "за", "source": src1,
        "columns": [{"col": "3", "tag": "a{code}_3", "name": "За звітний період"},
                    {"col": "4", "tag": "a{code}_4", "name": "За аналогічний період попереднього року"}],
        "sections": [{"title": "", "rows": build_rows(rows_from(t[i3], 2), {c: n for c, n in extras.items() if "3000" <= c < "3500"})}],
    })

    i3n = find_table(t, "Стаття", i3 + 1)
    forms.append({
        "family": "033", "table": "lineitems_s0103355", "form": "Форма № 3-н", "dkud": "1801006",
        "title": "Звіт про рух грошових коштів (за непрямим методом)", "period_label": "за", "source": src1,
        "columns": [{"col": "3", "tag": "a{code}_3", "name": "За звітний період: надходження"},
                    {"col": "4", "tag": "a{code}_4", "name": "За звітний період: видаток"},
                    {"col": "5", "tag": "a{code}_5", "name": "За аналогічний період попереднього року: надходження"},
                    {"col": "6", "tag": "a{code}_6", "name": "За аналогічний період попереднього року: видаток"}],
        # 3-н codes are not monotonic (3500.. then 3195..3415), so extras are passed explicitly
        "sections": [{"title": "", "rows": build_rows(rows_from(t[i3n][1:], 4), {c: n for c, n in extras.items() if "3200" <= c < "3600"}, bounded=False)}],
    })

    i4 = find_table(t, "Стаття", i3n + 1)
    hdr = t[i4][0]
    forms.append({
        "family": "040", "table": "lineitems_s0104010", "form": "Форма № 4", "dkud": "1801005",
        "title": "Звіт про власний капітал", "period_label": "за", "source": src1,
        "columns": [{"col": str(k + 3), "tag": "a{code}_" + str(k + 3), "name": name} for k, name in enumerate(hdr[2:10])],
        "sections": [{"title": "", "rows": build_rows(rows_from(t[i4], 8), pick("4"))}],
    })

    # НП(С)БО 25, form 1-м / 2-м (.doc → html via macOS textutil)
    doc = fetch(URL_SMALL, os.path.join(src, "small.doc"))
    html = os.path.join(src, "small.html")
    subprocess.run(["textutil", "-convert", "html", "-output", html, doc], check=True)
    s = tables_of(open(html, encoding="utf-8").read())
    j_a = find_table(s, "Актив")
    j_p = find_table(s, "Пасив", j_a)
    j_2 = find_table(s, "Стаття", j_p)
    forms.append({
        "family": "100", "table": "lineitems_s0110014", "form": "Форми № 1-м, № 2-м", "dkud": "1801006 / 1801007",
        "title": "Фінансова звітність малого підприємства", "period_label": "на",
        "source": "НП(С)БО 25, наказ Мінфіну №39 від 25.02.2000, додаток 1 (zakon.rada.gov.ua/laws/show/z0161-00)",
        "columns": [{"col": "3", "tag": "a{code}_3", "name": "На початок звітного року"},
                    {"col": "4", "tag": "a{code}_4", "name": "На кінець звітного періоду"}],
        "sections": [
            {"title": "1. Баланс (Форма № 1-м): Актив", "rows": build_rows(rows_from(s[j_a], 2))},
            {"title": "1. Баланс (Форма № 1-м): Пасив", "rows": build_rows(rows_from(s[j_p], 2))},
            {"title": "2. Звіт про фінансові результати (Форма № 2-м)", "rows": build_rows(rows_from(s[j_2], 2)),
             "columns": [{"col": "3", "tag": "b{code}_3", "name": "За звітний період"},
                         {"col": "4", "tag": "b{code}_4", "name": "За аналогічний період попереднього року"}]},
        ],
    })

    date12 = {"n1": "Дата звітності: рік", "n2": "Дата звітності: місяць", "lastday": "Дата звітності: число"}
    common_small = {"n13": "Дата звітності: рік", "n14": "Дата звітності: місяць", "lastday": "Дата звітності: число",
                    "my_date": "Дата, на яку складено баланс", "firm_telorg": "Телефон", "s_ch": "Середня кількість працівників"}
    for f in forms:
        if f["family"] == "001":
            f["header_fields"] = {**date12, "n3": "Середня кількість працівників",
                                  "n4": "Складено за національними положеннями (стандартами) бухгалтерського обліку (позначка)",
                                  "n5": "Складено за міжнародними стандартами фінансової звітності (позначка)",
                                  "my_date": "Дата, на яку складено баланс", "firm_telorg": "Телефон"}
        elif f["family"] == "002":
            f["header_fields"] = {**date12, "kved": "Код за КВЕД"}
        elif f["family"] == "100":
            f["header_fields"] = common_small
        else:
            f["header_fields"] = date12
        path = os.path.join(OUT, f"{f['family']}.json")
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(f, fh, ensure_ascii=False, indent=1)
            fh.write("\n")
        n = sum(1 for sec in f["sections"] for r in sec["rows"] if "code" in r)
        print(f"{path}: {n} lines")

    micro = os.path.join(os.path.dirname(os.path.abspath(__file__)), "micro_1ms_2ms.json")
    with open(micro, encoding="utf-8") as fh:
        m = json.load(fh)
    with open(os.path.join(OUT, "110.json"), "w", encoding="utf-8") as fh:
        json.dump(m, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    print(f"{OUT}/110.json: copied from {micro}")


if __name__ == "__main__":
    main()
