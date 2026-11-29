-- 001: read-only role, trigram search and a `companies` directory view.
--
-- `filings` has one row per submitted report; most questions start from a company, so
-- `companies` collapses it to one row per ЄДРПОУ (details taken from the newest latest
-- filing) plus the years and forms available. It is a materialized view: refresh it after
-- every import with `REFRESH MATERIALIZED VIEW CONCURRENTLY companies`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'finreports_ro') THEN
    CREATE ROLE finreports_ro LOGIN;
  END IF;
END
$$;

ALTER ROLE finreports_ro SET default_transaction_read_only = on;
ALTER ROLE finreports_ro SET statement_timeout = '15s';

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE MATERIALIZED VIEW IF NOT EXISTS companies AS
WITH agg AS (
  SELECT firm_edrpou,
         array_agg(DISTINCT period_year ORDER BY period_year) AS years,
         array_agg(DISTINCT form_code ORDER BY form_code)     AS forms,
         count(*)::int                                         AS filings_count,
         bool_or(fund_code IS NOT NULL)                        AS has_funds
  FROM filings
  WHERE is_latest AND firm_edrpou IS NOT NULL AND firm_edrpou <> ''
  GROUP BY firm_edrpou
),
last AS (
  SELECT DISTINCT ON (firm_edrpou)
         firm_edrpou, firm_name, firm_opfcd, firm_opfnm, firm_kvedcd, firm_kvednm,
         firm_adr, firm_terr, katottg, period_year
  FROM filings
  WHERE is_latest AND firm_edrpou IS NOT NULL AND firm_edrpou <> ''
  ORDER BY firm_edrpou, period_year DESC, filing_id DESC
)
SELECT l.firm_edrpou  AS edrpou,
       l.firm_name    AS name,
       l.firm_opfcd   AS opf_code,
       l.firm_opfnm   AS opf_name,
       l.firm_kvedcd  AS kved_code,
       l.firm_kvednm  AS kved_name,
       l.firm_adr     AS address,
       l.firm_terr    AS territory_code,
       l.katottg,
       l.period_year  AS last_year,
       a.years,
       a.forms,
       a.filings_count,
       a.has_funds
FROM last l
JOIN agg a USING (firm_edrpou);

CREATE UNIQUE INDEX IF NOT EXISTS companies_edrpou ON companies (edrpou);
CREATE INDEX IF NOT EXISTS companies_name_trgm ON companies USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS companies_kved ON companies (kved_code);

GRANT CONNECT ON DATABASE fin_report_govua TO finreports_ro;
GRANT USAGE ON SCHEMA public TO finreports_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO finreports_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO finreports_ro;
