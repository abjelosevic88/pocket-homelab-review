package server

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/abjelosevic88/pocket-homelab-review/internal/store"
)

// Reference files: guidelines, checklists, templates, an earlier contract —
// helper files that go with a review. They are read alongside the document
// but are not under review: no revisions, no comments on them, no compare.
// Any kind of file. Everyone who takes part (owner, approvers, reviewers)
// adds them; the owner, an approver or whoever added one renames or removes
// it. Observers open and download them.

const maxReferences = 30

// canAddReference: everyone who takes part; observers only read.
func canAddReference(rv *store.Review) bool { return canComment(rv) }

// canChangeReference: the owner or an approver, or whoever added the file.
func canChangeReference(rv *store.Review, f *store.ReferenceFile, uid int64) bool {
	return canModerate(rv) || (f.UploadedBy == uid && canAddReference(rv))
}

// inlineReference lists what the browser may show in place; everything else
// downloads. HTML, SVG and the like never render on this origin.
var inlineReference = map[string]string{
	"application/pdf": "application/pdf",
	"image/png":       "image/png",
	"image/jpeg":      "image/jpeg",
	"image/gif":       "image/gif",
	"image/webp":      "image/webp",
	"text/plain":      "text/plain; charset=utf-8",
	"text/markdown":   "text/plain; charset=utf-8",
	"text/csv":        "text/plain; charset=utf-8",
}

// referenceExt is the file's extension, kept for storage when it is plain.
func referenceExt(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if len(ext) < 2 || len(ext) > 10 {
		return ""
	}
	for _, r := range ext[1:] {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9') {
			return ""
		}
	}
	return ext
}

// referenceMime guesses the type from the name, then from the bytes.
func referenceMime(name string, head []byte) string {
	byExt := map[string]string{".md": "text/markdown", ".markdown": "text/markdown", ".csv": "text/csv", ".txt": "text/plain"}
	ext := referenceExt(name)
	if m, ok := byExt[ext]; ok {
		return m
	}
	if m := mime.TypeByExtension(ext); m != "" {
		if base, _, err := mime.ParseMediaType(m); err == nil {
			return base
		}
	}
	m := http.DetectContentType(head)
	if base, _, err := mime.ParseMediaType(m); err == nil {
		return base
	}
	return "application/octet-stream"
}

// cleanFilename keeps a readable, safe file name.
func cleanFilename(name, fallback string) string {
	name = strings.TrimSpace(filepath.Base(strings.ReplaceAll(name, "\\", "/")))
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, name)
	if name == "" || name == "." || name == "/" {
		return fallback
	}
	if r := []rune(name); len(r) > 200 {
		ext := []rune(filepath.Ext(name))
		if len(ext) > 12 {
			ext = nil
		}
		name = string(r[:200-len(ext)]) + string(ext)
	}
	return name
}

// handleUploadReference stores a reference file (multipart field "file",
// optional "note").
func (s *Server) handleUploadReference(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	rv := reviewFrom(ctx)
	if !canAddReference(rv) {
		writeErr(w, http.StatusForbidden, "observers can open reference materials but not add them")
		return
	}
	if !s.mustTakeComments(w, rv) {
		return
	}
	if s.store.CountReferences(ctx, rv.ID) >= maxReferences {
		writeErr(w, http.StatusConflict, fmt.Sprintf("a review holds up to %d reference files", maxReferences))
		return
	}
	limit := int64(s.cfg.MaxUploadMB) << 20
	r.Body = http.MaxBytesReader(w, r.Body, limit+1<<20)
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("the upload failed or is larger than %d MB", s.cfg.MaxUploadMB))
		return
	}
	defer r.MultipartForm.RemoveAll()
	f, hdr, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "a file is required (field \"file\")")
		return
	}
	defer f.Close()
	name := cleanFilename(hdr.Filename, "file")
	note := strings.TrimSpace(r.FormValue("note"))
	if len(note) > 1000 {
		writeErr(w, http.StatusBadRequest, "the note is too long (up to 1000 characters)")
		return
	}
	head := make([]byte, 512)
	n, _ := io.ReadFull(f, head)
	head = head[:n]
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		s.fail(w, err, "read upload")
		return
	}
	dir := filepath.Join(s.cfg.FilesDir, strconv.FormatInt(rv.ID, 10), "ref")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		s.fail(w, err, "store file")
		return
	}
	tmp, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		s.fail(w, err, "store file")
		return
	}
	h := sha256.New()
	size, err := io.Copy(io.MultiWriter(tmp, h), f)
	tmp.Close()
	if err != nil {
		os.Remove(tmp.Name())
		s.fail(w, err, "store file")
		return
	}
	if size > limit {
		os.Remove(tmp.Name())
		writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("the file is larger than %d MB", s.cfg.MaxUploadMB))
		return
	}
	if size == 0 {
		os.Remove(tmp.Name())
		writeErr(w, http.StatusBadRequest, "the file is empty")
		return
	}
	sum := hex.EncodeToString(h.Sum(nil))
	ext := referenceExt(name)
	rel := filepath.Join(strconv.FormatInt(rv.ID, 10), "ref", sum+ext)
	if err := os.Rename(tmp.Name(), filepath.Join(s.cfg.FilesDir, rel)); err != nil {
		os.Remove(tmp.Name())
		s.fail(w, err, "store file")
		return
	}
	ref := &store.ReferenceFile{ReviewID: rv.ID, Filename: name, Mime: referenceMime(name, head), Size: size, SHA256: sum, StoragePath: rel,
		Note: note, UploadedBy: actorID(ctx)}
	if err := s.store.AddReference(ctx, ref); err != nil {
		s.removeReferenceFileIfUnused(r, rel)
		s.fail(w, err, "save reference file")
		return
	}
	ref.UploaderName = displayName(userFrom(ctx))
	s.event(ctx, rv, store.Event{Kind: "reference.added", Summary: "Added reference material " + name}, "review")
	writeJSON(w, http.StatusCreated, ref)
}

// handleUpdateReference renames a reference file or changes its note.
func (s *Server) handleUpdateReference(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	rv := reviewFrom(ctx)
	ref, err := s.store.GetReference(ctx, rv.ID, idParam(r, "fid"))
	if err != nil {
		s.fail(w, err, "reference file")
		return
	}
	if !canChangeReference(rv, ref, actorID(ctx)) {
		writeErr(w, http.StatusForbidden, "only the owner, an approver or whoever added it can change it")
		return
	}
	if !s.mustTakeComments(w, rv) {
		return
	}
	var in struct {
		Filename *string `json:"filename"`
		Note     *string `json:"note"`
	}
	if err := decode(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if in.Filename != nil {
		ref.Filename = cleanFilename(*in.Filename, ref.Filename)
	}
	if in.Note != nil {
		ref.Note = strings.TrimSpace(*in.Note)
		if len(ref.Note) > 1000 {
			writeErr(w, http.StatusBadRequest, "the note is too long (up to 1000 characters)")
			return
		}
	}
	if err := s.store.UpdateReference(ctx, ref); err != nil {
		s.fail(w, err, "update reference file")
		return
	}
	s.hub.notify(rv.ID, actorID(ctx), "review")
	writeJSON(w, http.StatusOK, ref)
}

// handleDeleteReference removes a reference file.
func (s *Server) handleDeleteReference(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	rv := reviewFrom(ctx)
	ref, err := s.store.GetReference(ctx, rv.ID, idParam(r, "fid"))
	if err != nil {
		s.fail(w, err, "reference file")
		return
	}
	if !canChangeReference(rv, ref, actorID(ctx)) {
		writeErr(w, http.StatusForbidden, "only the owner, an approver or whoever added it can remove it")
		return
	}
	if !s.mustTakeComments(w, rv) {
		return
	}
	if err := s.store.DeleteReference(ctx, rv.ID, ref.ID); err != nil {
		s.fail(w, err, "remove reference file")
		return
	}
	s.removeReferenceFileIfUnused(r, ref.StoragePath)
	s.event(ctx, rv, store.Event{Kind: "reference.removed", Summary: "Removed reference material " + ref.Filename}, "review")
	w.WriteHeader(http.StatusNoContent)
}

// handleReferenceFile sends a reference file: in place when the browser can
// show it safely (PDF, pictures, plain text), as a download otherwise or
// with ?download=1.
func (s *Server) handleReferenceFile(w http.ResponseWriter, r *http.Request) {
	rv := reviewFrom(r.Context())
	ref, err := s.store.GetReference(r.Context(), rv.ID, idParam(r, "fid"))
	if err != nil {
		s.fail(w, err, "reference file")
		return
	}
	f, err := os.Open(filepath.Join(s.cfg.FilesDir, ref.StoragePath))
	if err != nil {
		s.fail(w, fmt.Errorf("the file %s is missing: %w", ref.Filename, err), "open reference file")
		return
	}
	defer f.Close()
	ctype, inline := inlineReference[ref.Mime]
	if !inline || r.URL.Query().Get("download") != "" {
		inline = false
		ctype = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if ref.Mime != "application/pdf" {
		// the browser's own PDF viewer needs scripts; nothing else does
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'")
	}
	w.Header().Set("Cache-Control", "private, max-age=86400")
	w.Header().Set("ETag", `"`+ref.SHA256+`"`)
	disposition := "attachment"
	if inline {
		disposition = "inline"
	}
	w.Header().Set("Content-Disposition", contentDisposition(disposition, ref.Filename))
	http.ServeContent(w, r, "", time.Time{}, f)
}

func (s *Server) removeReferenceFileIfUnused(r *http.Request, rel string) {
	if rel == "" || s.store.ReferencePathInUse(r.Context(), rel) {
		return
	}
	_ = os.Remove(filepath.Join(s.cfg.FilesDir, rel))
}
