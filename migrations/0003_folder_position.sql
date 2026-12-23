-- The place of a folder among its siblings, lowest first. Folders without one come last, by name.
ALTER TABLE folders ADD COLUMN position INTEGER;
