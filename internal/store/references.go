package store

import "context"

// ReferenceFile is a helper file that goes with a review (guidelines, a
// checklist, a template, an earlier contract): something to read alongside
// the document, not something being reviewed.
type ReferenceFile struct {
	ID           int64  `json:"id"`
	ReviewID     int64  `json:"review_id"`
	Filename     string `json:"filename"`
	Mime         string `json:"mime"`
	Size         int64  `json:"size"`
	SHA256       string `json:"sha256"`
	StoragePath  string `json:"-"`
	Note         string `json:"note"`
	UploadedBy   int64  `json:"uploaded_by"`
	UploaderName string `json:"uploader_name"`
	CreatedAt    string `json:"created_at"`
}

const referenceCols = `f.id, f.review_id, f.filename, f.mime, f.size, f.sha256, f.storage_path, f.note, COALESCE(f.uploaded_by, 0),
	COALESCE(NULLIF(u.name, ''), u.email, ''), f.created_at`

func scanReference(row interface{ Scan(...any) error }) (*ReferenceFile, error) {
	var f ReferenceFile
	if err := row.Scan(&f.ID, &f.ReviewID, &f.Filename, &f.Mime, &f.Size, &f.SHA256, &f.StoragePath, &f.Note, &f.UploadedBy, &f.UploaderName, &f.CreatedAt); err != nil {
		return nil, notFound(err)
	}
	return &f, nil
}

// AddReference stores a reference file's record.
func (s *Store) AddReference(ctx context.Context, f *ReferenceFile) error {
	if f.CreatedAt == "" {
		f.CreatedAt = Now()
	}
	res, err := s.DB.ExecContext(ctx, `INSERT INTO reference_files (review_id, filename, mime, size, sha256, storage_path, note, uploaded_by, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, f.ReviewID, f.Filename, f.Mime, f.Size, f.SHA256, f.StoragePath, f.Note, nullID(f.UploadedBy), f.CreatedAt)
	if err != nil {
		return err
	}
	f.ID, _ = res.LastInsertId()
	return nil
}

// ListReferences returns a review's reference files, oldest first.
func (s *Store) ListReferences(ctx context.Context, reviewID int64) ([]ReferenceFile, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT `+referenceCols+` FROM reference_files f LEFT JOIN users u ON u.id = f.uploaded_by
		WHERE f.review_id = ? ORDER BY f.id`, reviewID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ReferenceFile{}
	for rows.Next() {
		f, err := scanReference(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *f)
	}
	return out, rows.Err()
}

// GetReference returns one reference file of a review.
func (s *Store) GetReference(ctx context.Context, reviewID, id int64) (*ReferenceFile, error) {
	return scanReference(s.DB.QueryRowContext(ctx, `SELECT `+referenceCols+` FROM reference_files f LEFT JOIN users u ON u.id = f.uploaded_by
		WHERE f.review_id = ? AND f.id = ?`, reviewID, id))
}

// UpdateReference changes a reference file's name and note.
func (s *Store) UpdateReference(ctx context.Context, f *ReferenceFile) error {
	_, err := s.DB.ExecContext(ctx, `UPDATE reference_files SET filename = ?, note = ? WHERE review_id = ? AND id = ?`, f.Filename, f.Note, f.ReviewID, f.ID)
	return err
}

// DeleteReference removes a reference file's record.
func (s *Store) DeleteReference(ctx context.Context, reviewID, id int64) error {
	_, err := s.DB.ExecContext(ctx, `DELETE FROM reference_files WHERE review_id = ? AND id = ?`, reviewID, id)
	return err
}

// CountReferences is how many reference files a review has.
func (s *Store) CountReferences(ctx context.Context, reviewID int64) int {
	var n int
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(1) FROM reference_files WHERE review_id = ?`, reviewID).Scan(&n)
	return n
}

// ReferencePathInUse reports whether any reference file still points at a stored file.
func (s *Store) ReferencePathInUse(ctx context.Context, path string) bool {
	var n int
	_ = s.DB.QueryRowContext(ctx, `SELECT COUNT(1) FROM reference_files WHERE storage_path = ?`, path).Scan(&n)
	return n > 0
}
