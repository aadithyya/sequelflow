-- SequelFlow Extension Host workspace fixture.
-- The suite opens its own untitled documents; this file makes the launched
-- window a real SQL workspace so activation events and editor APIs behave as
-- they do for a user.
CREATE SCHEMA app;
CREATE TABLE app.users (id integer PRIMARY KEY, name text NOT NULL);
INSERT INTO app.users VALUES (1, 'Ada');
