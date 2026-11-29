-- 002: API keys. Every data request (REST, MCP, PDF) must carry one.
-- Only the sha256 of a key is stored; the key itself is shown once, when created
-- (`npm run keys -- create <name>`). The server role can read active keys, not change them.

CREATE TABLE IF NOT EXISTS api_keys (
  id            serial PRIMARY KEY,
  name          text NOT NULL,                 -- who / what uses it
  key_hash      text NOT NULL UNIQUE,          -- sha256 hex of the full key
  key_prefix    text NOT NULL,                 -- first chars, to recognise a key in logs
  rate_per_min  int  NOT NULL DEFAULT 120,     -- requests per minute for this key
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  note          text
);

GRANT SELECT (id, name, key_hash, key_prefix, rate_per_min, revoked_at) ON api_keys TO finreports_fb;
