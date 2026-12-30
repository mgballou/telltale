-- One row for each live link. The hash is unique, so the database alone decides whether a
-- run is already here, however many copies of it arrive at once.
CREATE TABLE runs (
  id                text PRIMARY KEY,
  content_hash      text NOT NULL,
  summary           text NOT NULL,
  delete_token_hash text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL
);

CREATE UNIQUE INDEX runs_content_hash ON runs (content_hash);

CREATE INDEX runs_expires_at ON runs (expires_at);
