-- feedback DB (finreports_feedback), separate from the open-data DB.
-- One row per report submitted through the submit_feedback MCP tool. The public server
-- connects as finreports_fb, which can insert reports and mark them notified, but cannot
-- read them back: triage happens with the owner role through `npm run feedback`.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'finreports_fb') THEN
    CREATE ROLE finreports_fb LOGIN;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS feedback (
  id              bigserial PRIMARY KEY,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  -- triage, managed by us
  status          text NOT NULL DEFAULT 'new'
                  CHECK (status IN ('new', 'triaged', 'in_progress', 'done', 'rejected', 'duplicate')),
  triage_notes    text,
  resolved_in     text,          -- release tag that fixed it, e.g. v0.3.0

  -- the report, written by the client's LLM
  category        text NOT NULL,
  severity        text NOT NULL,
  title           text NOT NULL,
  goal            text NOT NULL, -- what the user was trying to do
  expected        text NOT NULL,
  actual          text NOT NULL,
  steps           jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{tool, arguments, result_excerpt}]
  affected        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- {tools[], edrpou[], filing_ids[], form_codes[], years[]}
  proposed_change text NOT NULL,
  example         text NOT NULL, -- concrete request/response showing the desired behaviour
  user_quote      text,
  language        text,
  contact         text,          -- only if the user volunteered it
  client_app      text,          -- e.g. "Claude Desktop", as stated by the client

  -- request metadata, filled by the server
  user_agent      text,
  ip_hash         text,          -- salted sha256, for spotting floods; never the raw IP
  server_version  text,

  notified_at     timestamptz,
  notify_error    text
);

CREATE INDEX IF NOT EXISTS feedback_status_created ON feedback (status, created_at DESC);
CREATE INDEX IF NOT EXISTS feedback_ip_created ON feedback (ip_hash, created_at DESC);

GRANT CONNECT ON DATABASE finreports_feedback TO finreports_fb;
GRANT USAGE ON SCHEMA public TO finreports_fb;
GRANT INSERT ON feedback TO finreports_fb;
GRANT SELECT (id), UPDATE (notified_at, notify_error) ON feedback TO finreports_fb;
GRANT USAGE ON SEQUENCE feedback_id_seq TO finreports_fb;
