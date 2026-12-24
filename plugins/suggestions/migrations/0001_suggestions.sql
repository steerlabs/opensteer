CREATE TABLE suggestions (
  id text PRIMARY KEY NOT NULL,
  title text NOT NULL,
  detail text NOT NULL,
  text text NOT NULL,
  expires_at integer,
  updated_at integer NOT NULL
);
CREATE TABLE dismissed (
  id text PRIMARY KEY NOT NULL,
  dismissed_at integer NOT NULL
);
CREATE TABLE state (
  key text PRIMARY KEY NOT NULL,
  value text NOT NULL
);
INSERT INTO state (key, value) VALUES ('setup', 'offered');
