-- 002: rebuild `companies` so each detail comes from the newest filing where it is filled in.
--
-- In 001 every detail came from one "last" filing; large companies file several full forms and
-- most of them carry an empty header (no ОПФ, КВЕД or address), so e.g. АТ «Укрнафта» showed no
-- КВЕД although its Form 2 has 06.10. Also adds:
--   kved_name — from the most common name other filings give for that КВЕД code;
--   region    — oblast from the КАТОТТГ code (place of tax registration, not always the address).

CREATE TABLE IF NOT EXISTS katottg_regions (
  code   text PRIMARY KEY,   -- characters 3–4 of the КАТОТТГ code
  region text NOT NULL
);
INSERT INTO katottg_regions (code, region) VALUES
  ('01', 'Автономна Республіка Крим'), ('05', 'Вінницька'), ('07', 'Волинська'), ('12', 'Дніпропетровська'),
  ('14', 'Донецька'), ('18', 'Житомирська'), ('21', 'Закарпатська'), ('23', 'Запорізька'),
  ('26', 'Івано-Франківська'), ('32', 'Київська'), ('35', 'Кіровоградська'), ('44', 'Луганська'),
  ('46', 'Львівська'), ('48', 'Миколаївська'), ('51', 'Одеська'), ('53', 'Полтавська'), ('56', 'Рівненська'),
  ('59', 'Сумська'), ('61', 'Тернопільська'), ('63', 'Харківська'), ('65', 'Херсонська'), ('68', 'Хмельницька'),
  ('71', 'Черкаська'), ('73', 'Чернівецька'), ('74', 'Чернігівська'), ('80', 'м. Київ'), ('85', 'м. Севастополь')
ON CONFLICT (code) DO UPDATE SET region = EXCLUDED.region;

DROP MATERIALIZED VIEW IF EXISTS companies;

CREATE MATERIALIZED VIEW companies AS
WITH latest AS (
  SELECT * FROM filings
  WHERE is_latest AND firm_edrpou IS NOT NULL AND firm_edrpou <> ''
),
kved_names AS (
  SELECT DISTINCT ON (firm_kvedcd) firm_kvedcd, firm_kvednm
  FROM (SELECT firm_kvedcd, firm_kvednm, count(*) AS n FROM latest
        WHERE firm_kvedcd <> '' AND firm_kvednm <> '' GROUP BY 1, 2) x
  ORDER BY firm_kvedcd, n DESC
),
agg AS (
  SELECT firm_edrpou,
         -- newest non-empty value of each detail
         (array_agg(firm_name   ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE firm_name   <> ''))[1] AS name,
         (array_agg(firm_opfcd  ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE firm_opfcd  <> ''))[1] AS opf_code,
         (array_agg(firm_opfnm  ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE firm_opfnm  <> ''))[1] AS opf_name,
         (array_agg(firm_kvedcd ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE firm_kvedcd <> ''))[1] AS kved_code,
         (array_agg(firm_kvednm ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE firm_kvednm <> ''))[1] AS kved_name_filed,
         (array_agg(firm_adr    ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE firm_adr    <> ''))[1] AS address,
         (array_agg(firm_terr   ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE firm_terr   <> ''))[1] AS territory_code,
         (array_agg(katottg     ORDER BY period_year DESC, filing_id DESC) FILTER (WHERE katottg     <> ''))[1] AS katottg,
         max(period_year)                                       AS last_year,
         array_agg(DISTINCT period_year ORDER BY period_year)   AS years,
         array_agg(DISTINCT form_code ORDER BY form_code)       AS forms,
         count(*)::int                                          AS filings_count,
         bool_or(fund_code IS NOT NULL)                         AS has_funds
  FROM latest
  GROUP BY firm_edrpou
)
SELECT a.firm_edrpou AS edrpou,
       a.name,
       a.opf_code,
       a.opf_name,
       a.kved_code,
       coalesce(a.kved_name_filed, k.firm_kvednm) AS kved_name,
       a.address,
       a.territory_code,
       a.katottg,
       r.region,
       a.last_year,
       a.years,
       a.forms,
       a.filings_count,
       a.has_funds
FROM agg a
LEFT JOIN kved_names k ON k.firm_kvedcd = a.kved_code
LEFT JOIN katottg_regions r ON r.code = substr(a.katottg, 3, 2);

CREATE UNIQUE INDEX companies_edrpou ON companies (edrpou);
CREATE INDEX companies_name_trgm ON companies USING gin (name gin_trgm_ops);
CREATE INDEX companies_kved ON companies (kved_code);
CREATE INDEX companies_region ON companies (region);

GRANT SELECT ON companies, katottg_regions TO finreports_ro;
