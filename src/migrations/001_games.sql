-- One row per catalog entry; position keeps the worker's sort order.
CREATE TABLE games (
  position integer PRIMARY KEY,
  id       text    NOT NULL,
  data     jsonb   NOT NULL
);

-- Bumped by every catalog write, so readers skip reloading an unchanged catalog.
CREATE TABLE catalog_version (version bigint NOT NULL);
INSERT INTO catalog_version (version) VALUES (0);
