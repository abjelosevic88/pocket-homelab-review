package server

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"
)

func (h *harness) uploadReference(who string, rid int64, name string, data []byte, note string) (int, map[string]any) {
	h.t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", name)
	fw.Write(data)
	if note != "" {
		mw.WriteField("note", note)
	}
	mw.Close()
	req, _ := http.NewRequest("POST", fmt.Sprintf("%s/api/v1/reviews/%d/references", h.http.URL, rid), &buf)
	req.Header.Set("Authorization", "Bearer "+h.tok[who])
	req.Header.Set("Content-Type", mw.FormDataContentType())
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	out := map[string]any{}
	b, _ := io.ReadAll(res.Body)
	_ = json.Unmarshal(b, &out)
	return res.StatusCode, out
}

func (h *harness) fetch(who, path string) (*http.Response, string) {
	h.t.Helper()
	req, _ := http.NewRequest("GET", h.http.URL+"/api/v1"+path, nil)
	req.Header.Set("Authorization", "Bearer "+h.tok[who])
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, string(b)
}

func TestReferenceFiles(t *testing.T) {
	h := newHarness(t)
	rid := h.setup()
	p := func(s string) string { return fmt.Sprintf("/reviews/%d%s", rid, s) }

	// owner, approver and reviewers add them; observers read them
	code, guide := h.uploadReference("olga", rid, "Review guidelines.md", []byte("# Guidelines\n\nCheck the totals."), "Read first")
	must(t, code, 201, "owner adds guidelines")
	if guide["filename"] != "Review guidelines.md" || guide["note"] != "Read first" || guide["mime"] != "text/markdown" {
		t.Fatalf("guidelines: %v", guide)
	}
	code, list := h.uploadReference("ben", rid, "checklist.xlsx", []byte("PK\x03\x04 not really a spreadsheet"), "")
	must(t, code, 201, "approver adds a checklist")
	code, ritas := h.uploadReference("rita", rid, "mine.txt", []byte("x"), "")
	must(t, code, 201, "reviewer adds a reference file")
	code, _ = h.uploadReference("oscar", rid, "mine.txt", []byte("x"), "")
	must(t, code, 403, "observer adds a reference file")
	code, _ = h.uploadReference("olga", rid, "empty.txt", nil, "")
	must(t, code, 400, "empty file")
	code, _ = h.uploadReference("olga", rid, "page.html", []byte("<script>alert(1)</script>"), "")
	must(t, code, 201, "any kind of file")

	// they come with the review and are not revisions
	code, rv := h.do("oscar", "GET", p(""), nil)
	must(t, code, 200, "get review")
	refs := rv["references"].([]any)
	if len(refs) != 4 || len(rv["revisions"].([]any)) != 1 {
		t.Fatalf("references %d, revisions %d", len(refs), len(rv["revisions"].([]any)))
	}
	if refs[0].(map[string]any)["uploader_name"] == "" {
		t.Fatalf("no uploader name: %v", refs[0])
	}
	htmlID := int64(refs[3].(map[string]any)["id"].(float64))

	// text shows in place as plain text; HTML and spreadsheets download, sandboxed
	res, body := h.fetch("oscar", p(fmt.Sprintf("/references/%d/file", int64(guide["id"].(float64)))))
	if res.StatusCode != 200 || !strings.HasPrefix(res.Header.Get("Content-Type"), "text/plain") || !strings.HasPrefix(res.Header.Get("Content-Disposition"), "inline") || !strings.Contains(body, "Check the totals") {
		t.Fatalf("guidelines file: %d %v %q", res.StatusCode, res.Header, body)
	}
	res, _ = h.fetch("rita", p(fmt.Sprintf("/references/%d/file", htmlID)))
	if res.Header.Get("Content-Type") != "application/octet-stream" || !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment") || !strings.Contains(res.Header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("html must download sandboxed: %v", res.Header)
	}
	res, _ = h.fetch("rita", p(fmt.Sprintf("/references/%d/file?download=1", int64(guide["id"].(float64)))))
	if !strings.HasPrefix(res.Header.Get("Content-Disposition"), "attachment") {
		t.Fatalf("?download=1: %v", res.Header)
	}
	// someone not on the review sees nothing
	res, _ = h.fetch("adam", p(fmt.Sprintf("/references/%d/file", htmlID)))
	must(t, res.StatusCode, 404, "stranger opens a reference file")

	// the uploader, the owner or an approver renames/removes; others cannot
	lid := int64(list["id"].(float64))
	code, _ = h.do("rita", "PUT", p(fmt.Sprintf("/references/%d", lid)), map[string]any{"note": "mine now"})
	must(t, code, 403, "reviewer edits someone else's")
	code, _ = h.do("rita", "PUT", p(fmt.Sprintf("/references/%d", int64(ritas["id"].(float64)))), map[string]any{"note": "my notes"})
	must(t, code, 200, "reviewer edits own")
	code, _ = h.do("oscar", "DELETE", p(fmt.Sprintf("/references/%d", int64(ritas["id"].(float64)))), nil)
	must(t, code, 403, "observer removes")
	code, _ = h.do("ben", "DELETE", p(fmt.Sprintf("/references/%d", int64(ritas["id"].(float64)))), nil)
	must(t, code, 204, "approver removes a reviewer's file")
	code, out := h.do("ben", "PUT", p(fmt.Sprintf("/references/%d", lid)), map[string]any{"filename": "Checklist v2.xlsx", "note": "Tick every row"})
	must(t, code, 200, "approver edits own")
	if out["filename"] != "Checklist v2.xlsx" || out["note"] != "Tick every row" {
		t.Fatalf("edited: %v", out)
	}
	code, _ = h.do("olga", "DELETE", p(fmt.Sprintf("/references/%d", lid)), nil)
	must(t, code, 204, "owner removes the approver's file")
	code, _ = h.do("olga", "GET", p(fmt.Sprintf("/references/%d/file", lid)), nil)
	must(t, code, 404, "removed file is gone")

	// it is in the log
	code, evs := h.doList("olga", p("/events?kind=reference"))
	must(t, code, 200, "log")
	if len(evs) < 4 {
		t.Fatalf("reference events: %v", evs)
	}

	// a cancelled review takes no more files
	code, _ = h.do("olga", "POST", p("/status"), map[string]any{"action": "cancel"})
	must(t, code, 200, "cancel")
	code, _ = h.uploadReference("olga", rid, "late.txt", []byte("late"), "")
	must(t, code, 409, "add to a cancelled review")
}
