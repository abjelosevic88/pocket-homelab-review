-- Reference files: guidelines, checklists, templates and other helper files
-- that go with a review. They are not the document under review: no
-- revisions, no comments, no compare. Files live at
-- FILES_DIR/<review>/ref/<sha256><ext>.
CREATE TABLE reference_files (
  id           INTEGER PRIMARY KEY,
  review_id    INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  filename     TEXT NOT NULL,
  mime         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  uploaded_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX reference_files_review ON reference_files(review_id, id);
