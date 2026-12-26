package gitproxy

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

const branch = "refs/heads/factory/run-1/implement"
const token = "test-token-factory-local"

func request(upstream string) Request {
	end := time.Now().Add(time.Hour).UnixMilli()
	return Request{RunID: "run-1", Stage: Stage{ID: "implement", Attempt: 1}, Repo: "owner/project", Upstream: upstream + "/owner/project.git",
		PushRefs: []string{branch}, Credential: Credential{token, end}, ExpiresAt: end, Reach: "loopback"}
}
func proxy(t *testing.T, cap int64) *Proxy {
	t.Helper()
	p, err := Start(Config{MaxPackBytes: cap})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}
func open(t *testing.T, p *Proxy, r Request) Remote {
	t.Helper()
	s, err := p.Open(r)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestRealGit(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git is missing: cannot exercise git http-backend")
	}
	root := t.TempDir()
	env := append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0", "GIT_AUTHOR_NAME=factory", "GIT_AUTHOR_EMAIL=test@example.invalid", "GIT_COMMITTER_NAME=factory", "GIT_COMMITTER_EMAIL=test@example.invalid")
	git := func(dir string, args ...string) (string, error) {
		cmd := exec.Command(bin, args...)
		cmd.Dir, cmd.Env = dir, env
		out, e := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), e
	}
	must := func(dir string, args ...string) string {
		t.Helper()
		out, e := git(dir, args...)
		if e != nil {
			t.Fatalf("git %s failed: %v", args[0], e)
		}
		return out
	}
	repo := filepath.Join(root, "owner", "project.git")
	must(root, "init", "--bare", "-b", "main", repo)
	must(repo, "config", "http.receivepack", "true")
	must(repo, "config", "receive.advertisePushOptions", "true")
	seed := filepath.Join(root, "seed")
	must(root, "init", "-b", "main", seed)
	must(seed, "commit", "--allow-empty", "-m", "base")
	must(seed, "push", repo, "HEAD:refs/heads/main")
	base := must(seed, "rev-parse", "HEAD")
	var mu sync.Mutex
	var paths, auth []string
	var backendLogs bytes.Buffer
	backend := cgi.Handler{Path: filepath.Join(must(root, "--exec-path"), "git-http-backend"), Env: []string{"GIT_PROJECT_ROOT=" + root, "GIT_HTTP_EXPORT_ALL=1"}, Stderr: &backendLogs}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		paths = append(paths, r.URL.RequestURI())
		auth = append(auth, r.Header.Get("Authorization"))
		if len(r.Header.Values("Authorization")) != 1 || r.Header.Get("Cookie") != "" || r.Header.Get("Referer") != "" {
			t.Error("unexpected client header at forge")
		}
		backend.ServeHTTP(w, r)
	}))
	defer up.Close()
	p := proxy(t, 4096)
	req := request(up.URL)
	s := open(t, p, req)
	secrets := sensitive(req.Credential, strings.Split(s.RemoteURL, "/")[4])
	client := filepath.Join(root, "client")
	must(root, "-c", "protocol.version=2", "-c", "http.extraHeader=Authorization: Bearer test-token-spoof", "clone", s.RemoteURL, client)
	must(seed, "commit", "--allow-empty", "-m", "fetch me")
	must(seed, "push", repo, "HEAD:refs/heads/main")
	must(client, "fetch", "origin", "main")
	must(client, "merge", "--ff-only", "FETCH_HEAD")
	must(client, "commit", "--allow-empty", "-m", "implement")
	head := must(client, "rev-parse", "HEAD")
	count := 0
	check := func(want map[string]string) {
		t.Helper()
		all, err := p.Pushes(s.ID)
		if err != nil || len(all) != count+len(want) {
			t.Fatalf("expected %d new records; total %d (previous %d)", len(want), len(all), count)
		}
		got := map[string]string{}
		for _, v := range all[count:] {
			if v.At <= 0 || v.Accepted != (v.Reason == "") || !oid(v.OldSHA) || !oid(v.NewSHA) {
				t.Fatal("invalid audit record")
			}
			got[v.Ref] = v.Reason
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("wrong outcomes: %v", got)
		}
		count = len(all)
	}
	receiveCalls := func() int {
		mu.Lock()
		defer mu.Unlock()
		count := 0
		for _, v := range paths {
			if strings.HasSuffix(v, "/git-receive-pack") {
				count++
			}
		}
		return count
	}
	refuse := func(reason string, want map[string]string, args ...string) {
		t.Helper()
		before := receiveCalls()
		out, e := git(client, append([]string{"push"}, args...)...)
		if e == nil || !strings.Contains(out, "factory: push refused: "+reason) {
			for _, v := range secrets {
				out = strings.ReplaceAll(out, v, "[redacted]")
			}
			t.Fatalf("git push did not report expected refusal %q: %s", reason, out)
		}
		if strings.Contains(out, token) {
			t.Fatal("forge credential in git output")
		}
		if receiveCalls() != before {
			t.Fatal("refused push reached upstream")
		}
		check(want)
	}
	must(client, "push", "origin", "HEAD:"+branch)
	check(map[string]string{branch: ""})
	if stored := must(repo, "rev-parse", branch); stored != head {
		t.Fatal("allowed branch did not advance")
	}
	must(client, "commit", "--allow-empty", "-m", "another commit")
	refuse("refs/heads/main is not this run's branch", map[string]string{"refs/heads/main": "ref_not_allowed"}, "origin", "HEAD:refs/heads/main")
	refuse("refs/heads/unrelated is not this run's branch", map[string]string{branch: "batch_refused", "refs/heads/unrelated": "ref_not_allowed"}, "origin", "HEAD:"+branch, "HEAD:refs/heads/unrelated")
	refuse("deletes are not allowed", map[string]string{branch: "delete_refused"}, "origin", ":"+branch)
	refuse("tags are not allowed", map[string]string{"refs/tags/v1": "tag_refused"}, "origin", "HEAD:refs/tags/v1")
	refuse("refs/heads/main is not this run's branch", map[string]string{"refs/heads/main": "ref_not_allowed"}, "--force", "origin", base+":refs/heads/main")
	refuse("unsupported push capability or option", map[string]string{branch: "unsupported_option"}, "-o", "test-option", "origin", "HEAD:"+branch)
	blob := make([]byte, 2<<20)
	rand.Read(blob)
	if err := os.WriteFile(filepath.Join(client, "large"), blob, 0600); err != nil {
		t.Fatal(err)
	}
	must(client, "add", "large")
	must(client, "commit", "-m", "large pack")
	refuse("pack exceeds the size limit", map[string]string{branch: "too_large"}, "origin", "HEAD:"+branch)
	if must(repo, "rev-parse", branch) != head || must(repo, "rev-parse", "refs/heads/main") != must(seed, "rev-parse", "HEAD") {
		t.Fatal("refused push changed a ref")
	}
	// Exercise a forge-side non-fast-forward rejection and audit the actual
	// Git status despite HTTP 200.
	must(repo, "config", "receive.denyNonFastForwards", "true")
	out, e := git(client, "push", "--force", "origin", base+":"+branch)
	if e == nil || !strings.Contains(out, "upstream rejected") {
		t.Fatal("missing upstream refusal")
	}
	check(map[string]string{branch: "upstream_refused"})
	// A shallow checkout sends boundary declarations before its first ref.
	shallowReq := req
	shallowReq.Stage.ID = "shallow"
	shallowReq.PushRefs = []string{"refs/heads/factory/run-1/shallow"}
	shallowSession := open(t, p, shallowReq)
	shallowDir := filepath.Join(root, "shallow")
	must(root, "clone", "--depth=1", shallowSession.RemoteURL, shallowDir)
	must(shallowDir, "commit", "--allow-empty", "-m", "from a shallow checkout")
	must(shallowDir, "push", "origin", "HEAD:"+shallowReq.PushRefs[0])
	// Check discovery bodies and headers as well as backend request captures.
	res, e := http.Get(s.RemoteURL + "/info/refs?service=git-receive-pack")
	if e != nil {
		t.Fatal("discovery failed")
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	mu.Lock()
	defer mu.Unlock()
	for _, a := range auth {
		if a != "Basic "+base64.StdEncoding.EncodeToString([]byte("x-access-token:"+token)) {
			t.Fatal("missing or incorrect upstream credential")
		}
	}
	for _, sec := range secrets {
		if strings.Contains(string(body), sec) || strings.Contains(backendLogs.String(), sec) || strings.Contains(strings.Join(paths, " "), sec) {
			t.Fatal("sensitive information disclosed")
		}
		for _, vs := range res.Header {
			if strings.Contains(strings.Join(vs, " "), sec) {
				t.Fatal("sensitive response header")
			}
		}
	}
}

// A pull request head (refs/pull/N/head, which a fork's head also gets on the base repository)
// is fetchable by ref and by commit id through a session that has no push refs.
func TestRealGitPullRequestHead(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git is missing: cannot exercise git http-backend")
	}
	root := t.TempDir()
	env := append(os.Environ(), "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_CONFIG_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0", "GIT_AUTHOR_NAME=factory", "GIT_AUTHOR_EMAIL=test@example.invalid", "GIT_COMMITTER_NAME=factory", "GIT_COMMITTER_EMAIL=test@example.invalid")
	must := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command(bin, args...)
		cmd.Dir, cmd.Env = dir, env
		out, e := cmd.CombinedOutput()
		if e != nil {
			t.Fatalf("git %s failed: %v: %s", args[0], e, out)
		}
		return strings.TrimSpace(string(out))
	}
	repo := filepath.Join(root, "owner", "project.git")
	must(root, "init", "--bare", "-b", "main", repo)
	seed := filepath.Join(root, "seed")
	must(root, "init", "-b", "main", seed)
	must(seed, "commit", "--allow-empty", "-m", "base")
	base := must(seed, "rev-parse", "HEAD")
	must(seed, "push", repo, "HEAD:refs/heads/main")
	// The head is on no branch of the base repository, as a fork's would be.
	must(seed, "commit", "--allow-empty", "-m", "pull request")
	head := must(seed, "rev-parse", "HEAD")
	must(seed, "push", repo, "HEAD:refs/pull/1/head")
	must(seed, "checkout", "-q", base)
	must(seed, "commit", "--allow-empty", "-m", "main moved on")
	must(seed, "push", repo, "HEAD:refs/heads/main")
	backend := cgi.Handler{Path: filepath.Join(must(root, "--exec-path"), "git-http-backend"), Env: []string{"GIT_PROJECT_ROOT=" + root, "GIT_HTTP_EXPORT_ALL=1"}}
	up := httptest.NewServer(&backend)
	defer up.Close()
	p := proxy(t, 4096)
	req := request(up.URL)
	req.PushRefs = nil
	s := open(t, p, req)
	for name, refspec := range map[string]string{"by commit id": head, "by ref": "+refs/pull/1/head:refs/remotes/origin/pr-head"} {
		client := filepath.Join(root, "client-"+strings.ReplaceAll(name, " ", "-"))
		must(root, "init", "-q", client)
		must(client, "remote", "add", "origin", s.RemoteURL)
		must(client, "fetch", "-q", "--no-tags", "origin", base)
		must(client, "fetch", "-q", "--no-tags", "origin", refspec)
		if got := must(client, "rev-parse", "--verify", head+"^{commit}"); got != head {
			t.Fatalf("%s: fetched %s, want %s", name, got, head)
		}
		must(client, "cat-file", "-e", base)
		must(client, "merge-base", "--is-ancestor", base, head)
	}
}

func TestUploadPackEarlyResponseWhileBodyInFlight(t *testing.T) {
	chunk := bytes.Repeat([]byte("@"), 64*1024)
	nextChunk := make(chan struct{})
	var release sync.Once
	releaseNext := func() { release.Do(func() { close(nextChunk) }) }
	defer releaseNext()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Respond before reading r.Body to mirror an early-responding upstream while
		// the proxy's outbound transport is still copying a streaming POST body.
		_ = http.NewResponseController(w).EnableFullDuplex()
		w.Header().Set("Content-Type", "application/x-git-upload-pack-result")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(chunk)
		w.(http.Flusher).Flush()
		select {
		case <-nextChunk:
		case <-r.Context().Done():
			return
		}
		_, _ = w.Write(chunk)
	}))
	defer up.Close()
	p := proxy(t, 4096)
	s := open(t, p, request(up.URL))
	pr, pw := io.Pipe()
	defer pw.Close()
	req, err := http.NewRequest("POST", s.RemoteURL+"/git-upload-pack", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = 4
	req.Header.Set("Content-Type", "application/x-git-upload-pack-request")
	go func() {
		_, _ = pw.Write([]byte("00"))
	}()
	client := &http.Client{Timeout: 5 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", res.StatusCode)
	}
	// Read the first chunk before finishing the request body so gitproxy's server
	// has already written headers while p.client is still waiting on r.Body.
	first := make([]byte, 32*1024)
	if _, err := io.ReadFull(res.Body, first); err != nil {
		t.Fatalf("read first chunk: %v", err)
	}
	if _, err := pw.Write([]byte("00")); err != nil {
		t.Fatalf("finish request body: %v", err)
	}
	if err := pw.Close(); err != nil {
		t.Fatalf("close request body: %v", err)
	}
	releaseNext()
	rest, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("read remaining pack: %v", err)
	}
	if got, want := len(first)+len(rest), 2*len(chunk); got != want {
		t.Fatalf("pack length = %d, want %d", got, want)
	}
}
