-- The place of an image in its folder's custom order, highest first. It is on the same scale as
-- created_at, which is used until the image is moved by hand, so new uploads come first.
ALTER TABLE images ADD COLUMN position REAL;
