package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestRingBufferDefault4MBAndUTF8AnsiAlignment(t *testing.T) {
	// 1. Default capacity must be 4 MiB (DEC-08).
	r := NewRingBuffer(0)
	if r.Capacity() != DefaultScrollbackBytes || r.Capacity() != 4*1024*1024 {
		t.Fatalf("expected default capacity %d, got %d", 4*1024*1024, r.Capacity())
	}

	// Write >5 MiB of Chinese + 24-bit TrueColor ANSI lines across wrap boundary.
	line := "\x1b[38;2;255;140;42m你好世界・端到端回放校验\x1b[0m line=%06d\n"
	var totalBytes uint64
	for i := 0; totalBytes < 5*1024*1024+12345; i++ {
		chunk := []byte(fmt.Sprintf(line, i))
		totalBytes = r.Append(chunk)
	}
	if r.Cursor() != totalBytes {
		t.Fatalf("cursor mismatch: got %d want %d", r.Cursor(), totalBytes)
	}
	if r.ValidStart() < r.RawStart() {
		t.Fatalf("validStart %d < rawStart %d", r.ValidStart(), r.RawStart())
	}

	data, start, snap, validStart, truncated := r.Snapshot(0)
	if !truncated {
		t.Fatalf("expected truncated=true after >5 MiB written to 4 MiB ring")
	}
	if start != validStart || snap != totalBytes {
		t.Fatalf("unexpected snapshot bounds: start=%d validStart=%d snap=%d total=%d", start, validStart, snap, totalBytes)
	}
	if len(data) < 3*1024*1024 || len(data) > 4*1024*1024 {
		t.Fatalf("unexpected replay length: %d", len(data))
	}
	if !utf8.Valid(data) {
		t.Fatalf("replay contains invalid UTF-8 bytes")
	}
	if strings.ContainsRune(string(data), utf8.RuneError) {
		t.Fatalf("replay contains U+FFFD replacement rune")
	}
	// Must start cleanly on a complete escape sequence, never a headless CSI fragment.
	if !bytes.HasPrefix(data, []byte("\x1b[38;2;255;140;42m")) {
		prefixLen := 32
		if len(data) < prefixLen {
			prefixLen = len(data)
		}
		t.Fatalf("replay did not align cleanly after overwrite: prefix=%q", string(data[:prefixLen]))
	}

	// Incremental snapshot from mid-cursor must be exact and non-truncated.
	mid := snap - 1024
	inc, incStart, incSnap, _, incTrunc := r.Snapshot(mid)
	if incTrunc {
		t.Fatalf("expected truncated=false for in-window cursor")
	}
	if incStart != mid || incSnap != snap || len(inc) != 1024 {
		t.Fatalf("unexpected incremental snapshot: start=%d snap=%d len=%d", incStart, incSnap, len(inc))
	}
	if !bytes.Equal(inc, data[len(data)-1024:]) {
		t.Fatalf("incremental slice does not match tail of full replay")
	}
}

func TestRingBufferSmallWindowNoNewlinesUTF8AndAnsiCutPoints(t *testing.T) {
	// Test every possible cut point through a multi-byte UTF-8 + 24-bit ANSI unit WITHOUT newlines.
	unit := []byte("\x1b[38;2;12;34;56m汉字测试🚀\x1b[0m")
	capBytes := MinScrollbackBytes // 4096

	for offset := 0; offset < len(unit); offset++ {
		r := NewRingBuffer(capBytes)
		// Seed with offset padding bytes so the wrap boundary lands at every byte inside unit.
		if offset > 0 {
			r.Append(bytes.Repeat([]byte("A"), offset))
		}
		for r.Cursor() < uint64(capBytes*2+len(unit)*4) {
			r.Append(unit)
		}
		data, _, _, _, truncated := r.Snapshot(0)
		if !truncated {
			t.Fatalf("offset=%d: expected truncated=true", offset)
		}
		if len(data) == 0 {
			t.Fatalf("offset=%d: replay is empty", offset)
		}
		if !utf8.Valid(data) {
			t.Fatalf("offset=%d: invalid UTF-8 at start=%x", offset, data[:min(16, len(data))])
		}
		// Must not begin with a headless CSI fragment like "[38;2;", "8;2;", ";56m", or "0m".
		if data[0] != 0x1b {
			t.Fatalf("offset=%d: expected ANSI stream without newlines to align to ESC, got prefix=%q", offset, string(data[:min(24, len(data))]))
		}
	}
}

func TestProtocolRoundTrip(t *testing.T) {
	ctrlBytes, err := EncodeCtrlFrame(map[string]any{"req_id": "r1", "op": "ping"})
	if err != nil {
		t.Fatalf("EncodeCtrlFrame: %v", err)
	}
	stdinBytes := EncodeStdinFrame("sess-1", []byte("hello\n"))
	stdoutBytes := EncodeDataFrame(FrameStdout, "sess-1", 1234567890123, []byte("world"))
	replayBytes := EncodeDataFrame(FrameReplayChunk, "sess-1", 99, []byte("old"))

	stream := bytes.NewReader(bytes.Join([][]byte{ctrlBytes, stdinBytes, stdoutBytes, replayBytes}, nil))

	f1, err := ReadFrame(stream)
	if err != nil || f1.Type != FrameCtrl {
		t.Fatalf("f1 err=%v type=%d", err, f1.Type)
	}
	f2, err := ReadFrame(stream)
	if err != nil || f2.Type != FrameStdin {
		t.Fatalf("f2 err=%v type=%d", err, f2.Type)
	}
	sid, raw, err := DecodeStdinPayload(f2.Payload)
	if err != nil || sid != "sess-1" || string(raw) != "hello\n" {
		t.Fatalf("DecodeStdinPayload got sid=%q raw=%q err=%v", sid, string(raw), err)
	}
	f3, err := ReadFrame(stream)
	if err != nil || f3.Type != FrameStdout {
		t.Fatalf("f3 err=%v type=%d", err, f3.Type)
	}
	sid, cur, raw, err := DecodeDataPayload(f3.Payload)
	if err != nil || sid != "sess-1" || cur != 1234567890123 || string(raw) != "world" {
		t.Fatalf("DecodeDataPayload stdout got sid=%q cur=%d raw=%q err=%v", sid, cur, string(raw), err)
	}
	f4, err := ReadFrame(stream)
	if err != nil || f4.Type != FrameReplayChunk {
		t.Fatalf("f4 err=%v type=%d", err, f4.Type)
	}
	sid, cur, raw, err = DecodeDataPayload(f4.Payload)
	if err != nil || sid != "sess-1" || cur != 99 || string(raw) != "old" {
		t.Fatalf("DecodeDataPayload replay got sid=%q cur=%d raw=%q err=%v", sid, cur, string(raw), err)
	}
}

type testClient struct {
	conn net.Conn
}

func dialRawTestClient(t *testing.T, sock string) *testClient {
	t.Helper()
	c, err := net.DialTimeout("unix", sock, 2*time.Second)
	if err != nil {
		t.Fatalf("dial unix %s: %v", sock, err)
	}
	return &testClient{conn: c}
}

func dialTestClient(t *testing.T, sock string) *testClient {
	t.Helper()
	tc := dialRawTestClient(t, sock)
	secretPath := filepath.Join(filepath.Dir(sock), "pty.secret")
	rawSecret, err := os.ReadFile(secretPath)
	if err != nil {
		_ = tc.conn.Close()
		t.Fatalf("read pty.secret %s: %v", secretPath, err)
	}
	resp := tc.rpc(t, map[string]any{
		"op":    "auth",
		"token": strings.TrimSpace(string(rawSecret)),
	})
	if ok, _ := resp["ok"].(bool); !ok {
		_ = tc.conn.Close()
		t.Fatalf("auth handshake failed: %v", resp)
	}
	return tc
}

func (tc *testClient) sendCtrl(t *testing.T, req map[string]any) {
	t.Helper()
	b, err := EncodeCtrlFrame(req)
	if err != nil {
		t.Fatalf("encode ctrl: %v", err)
	}
	if err := writeAll(tc.conn, b); err != nil {
		t.Fatalf("write ctrl: %v", err)
	}
}

func (tc *testClient) sendStdin(t *testing.T, sid string, data []byte) {
	t.Helper()
	if err := writeAll(tc.conn, EncodeStdinFrame(sid, data)); err != nil {
		t.Fatalf("write stdin: %v", err)
	}
}

func (tc *testClient) readFrameTimeout(t *testing.T, timeout time.Duration) Frame {
	t.Helper()
	_ = tc.conn.SetReadDeadline(time.Now().Add(timeout))
	f, err := ReadFrame(tc.conn)
	if err != nil {
		t.Fatalf("ReadFrame: %v", err)
	}
	return f
}

func (tc *testClient) rpc(t *testing.T, req map[string]any) map[string]any {
	t.Helper()
	reqID := fmt.Sprintf("req-%d", time.Now().UnixNano())
	req["req_id"] = reqID
	tc.sendCtrl(t, req)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		f := tc.readFrameTimeout(t, time.Until(deadline))
		if f.Type != FrameCtrl {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(f.Payload, &m); err != nil {
			t.Fatalf("unmarshal ctrl: %v", err)
		}
		if m["req_id"] == reqID {
			return m
		}
	}
	t.Fatalf("timed out waiting for rpc %v", req["op"])
	return nil
}

func shortTempDir(t *testing.T) string {
	t.Helper()
	// macOS sockaddr_un.sun_path is limited to 104 bytes; t.TempDir() includes the
	// full test name under /var/folders/... and can exceed 104 bytes.
	dir, err := os.MkdirTemp("/tmp", "ptyd-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() {
		_ = os.RemoveAll(dir)
	})
	return dir
}

func TestDaemonPermissionsCtrlCResizeAndDisconnectSurvival(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS PTY test only runs on darwin")
	}

	tmpDir := shortTempDir(t)
	runDir := filepath.Join(tmpDir, "run")
	sockPath := filepath.Join(runDir, "pty.sock")

	d := NewDaemon(sockPath, DefaultScrollbackBytes, filepath.Join(runDir, "pty.pid"))
	if err := d.Start(); err != nil {
		t.Fatalf("daemon.Start: %v", err)
	}
	defer d.Shutdown()

	// 1. Verify directory 0700 and socket 0600 permissions.
	dirInfo, err := os.Stat(runDir)
	if err != nil {
		t.Fatalf("stat runDir: %v", err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("expected runDir perm 0700, got %04o", perm)
	}
	sockInfo, err := os.Stat(sockPath)
	if err != nil {
		t.Fatalf("stat sockPath: %v", err)
	}
	if perm := sockInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected sockPath perm 0600, got %04o", perm)
	}

	// 2. Test TIOCSWINSZ resize + Ctrl+C (\x03) delivery to controlling terminal foreground pgrp.
	c1 := dialTestClient(t, sockPath)
	defer c1.conn.Close()

	ping := c1.rpc(t, map[string]any{"op": "ping"})
	if ok, _ := ping["ok"].(bool); !ok {
		t.Fatalf("ping failed: %v", ping)
	}
	if sb, _ := ping["default_scrollback_bytes"].(float64); int(sb) != DefaultScrollbackBytes {
		t.Fatalf("expected default_scrollback_bytes=%d, got %v", DefaultScrollbackBytes, ping["default_scrollback_bytes"])
	}

	// Session 1: verify initial size, resize via TIOCSWINSZ, then trap SIGINT and verify Ctrl+C (\x03).
	// Use shell builtin `read` instead of external `sleep 30` so macOS /bin/sh (bash 3.2) has no
	// fork/exec window where SIGINT can be deferred until an external child exits.
	script := `trap 'echo CAUGHT_CTRL_C; exit 130' INT; stty size; echo READY_RESIZE; read line; stty size; echo READY_INT; read wait_int`
	createResp := c1.rpc(t, map[string]any{
		"op":      "create",
		"id":      "sess-ctrlc",
		"command": "/bin/sh",
		"args":    []string{"-c", script},
		"cols":    88,
		"rows":    27,
	})
	if ok, _ := createResp["ok"].(bool); !ok {
		t.Fatalf("create failed: %v", createResp)
	}

	attachResp := c1.rpc(t, map[string]any{
		"op":          "attach",
		"id":          "sess-ctrlc",
		"last_cursor": 0,
		"mode":        "interactive",
	})
	if ok, _ := attachResp["ok"].(bool); !ok {
		t.Fatalf("attach failed: %v", attachResp)
	}

	var output bytes.Buffer
	var sawExited bool
	var exitCode float64
	readUntil := func(substr string, timeout time.Duration) {
		deadline := time.Now().Add(timeout)
		for !strings.Contains(output.String(), substr) && time.Now().Before(deadline) {
			_ = c1.conn.SetReadDeadline(deadline)
			f, err := ReadFrame(c1.conn)
			if err != nil {
				t.Fatalf("timed out/error (%v) waiting for %q; sawExited=%v exitCode=%v; got:\n%s",
					err, substr, sawExited, exitCode, output.String())
			}
			if f.Type == FrameStdout || f.Type == FrameReplayChunk {
				_, _, raw, err := DecodeDataPayload(f.Payload)
				if err == nil {
					output.Write(raw)
				}
			} else if f.Type == FrameCtrl {
				var m map[string]any
				_ = json.Unmarshal(f.Payload, &m)
				if m["op"] == "exited" {
					sawExited = true
					exitCode, _ = m["exit_code"].(float64)
				}
			}
		}
		if !strings.Contains(output.String(), substr) {
			t.Fatalf("timed out waiting for %q; sawExited=%v exitCode=%v; got:\n%s",
				substr, sawExited, exitCode, output.String())
		}
	}

	readUntil("READY_RESIZE", 5*time.Second)
	if !strings.Contains(output.String(), "27 88") {
		t.Fatalf("expected initial stty size '27 88', got:\n%s", output.String())
	}

	// Resize to 132x45 and trigger second stty size.
	resizeResp := c1.rpc(t, map[string]any{"op": "resize", "id": "sess-ctrlc", "cols": 132, "rows": 45})
	if ok, _ := resizeResp["ok"].(bool); !ok {
		t.Fatalf("resize failed: %v", resizeResp)
	}
	c1.sendStdin(t, "sess-ctrlc", []byte("go\n"))
	readUntil("READY_INT", 5*time.Second)
	if !strings.Contains(output.String(), "45 132") {
		t.Fatalf("expected resized stty size '45 132', got:\n%s", output.String())
	}

	// Send Ctrl+C (0x03) through PTY stdin; controlling tty MUST deliver SIGINT to foreground pgrp.
	c1.sendStdin(t, "sess-ctrlc", []byte{0x03})
	readUntil("CAUGHT_CTRL_C", 5*time.Second)

	deadline := time.Now().Add(5 * time.Second)
	for !sawExited && time.Now().Before(deadline) {
		f := c1.readFrameTimeout(t, time.Until(deadline))
		if f.Type == FrameCtrl {
			var m map[string]any
			_ = json.Unmarshal(f.Payload, &m)
			if m["op"] == "exited" {
				sawExited = true
				exitCode, _ = m["exit_code"].(float64)
			}
		}
	}
	if !sawExited || int(exitCode) != 130 {
		t.Fatalf("expected exited with code 130 after Ctrl+C, got exited=%v code=%v", sawExited, exitCode)
	}

	// 3. Disconnect client MUST NOT kill running PTY session!
	c2 := dialTestClient(t, sockPath)
	create2 := c2.rpc(t, map[string]any{
		"op":      "create",
		"id":      "sess-survive",
		"command": "/bin/sh",
		"args":    []string{"-c", `echo BEFORE_DISCONNECT; sleep 0.2; echo DURING_DISCONNECT; sleep 30`},
	})
	sessMap, _ := create2["session"].(map[string]any)
	origPID := int(sessMap["pid"].(float64))
	if origPID <= 0 {
		t.Fatalf("invalid pid: %v", sessMap)
	}
	// Abruptly close c2 without detaching!
	_ = c2.conn.Close()

	time.Sleep(350 * time.Millisecond)

	// Reconnect with a fresh client c3 and verify session is still alive with exact same PID & scrollback!
	c3 := dialTestClient(t, sockPath)
	defer c3.conn.Close()
	listResp := c3.rpc(t, map[string]any{"op": "list"})
	sessions, _ := listResp["sessions"].([]any)
	var found map[string]any
	for _, item := range sessions {
		m := item.(map[string]any)
		if m["id"] == "sess-survive" {
			found = m
		}
	}
	if found == nil {
		t.Fatalf("sess-survive disappeared after client disconnect!")
	}
	if int(found["pid"].(float64)) != origPID {
		t.Fatalf("PID changed across disconnect: orig=%d now=%v", origPID, found["pid"])
	}
	if exited, _ := found["exited"].(bool); exited {
		t.Fatalf("sess-survive unexpectedly exited after client disconnect")
	}

	// Attach and collect replay until replay_end.
	_ = c3.rpc(t, map[string]any{"op": "attach", "id": "sess-survive", "last_cursor": 0})
	var replay bytes.Buffer
	gotEnd := false
	endDeadline := time.Now().Add(5 * time.Second)
	for !gotEnd && time.Now().Before(endDeadline) {
		f := c3.readFrameTimeout(t, time.Until(endDeadline))
		if f.Type == FrameReplayChunk || f.Type == FrameStdout {
			_, _, raw, err := DecodeDataPayload(f.Payload)
			if err == nil {
				replay.Write(raw)
			}
		} else if f.Type == FrameCtrl {
			var m map[string]any
			_ = json.Unmarshal(f.Payload, &m)
			if m["op"] == "replay_end" {
				gotEnd = true
			}
		}
	}
	if !gotEnd {
		t.Fatalf("never received replay_end")
	}
	if !strings.Contains(replay.String(), "BEFORE_DISCONNECT") || !strings.Contains(replay.String(), "DURING_DISCONNECT") {
		t.Fatalf("expected both disconnect markers in replay, got:\n%s", replay.String())
	}

	// Kill cleanly.
	killResp := c3.rpc(t, map[string]any{"op": "kill", "id": "sess-survive"})
	if ok, _ := killResp["ok"].(bool); !ok {
		t.Fatalf("kill failed: %v", killResp)
	}
}

func TestPauseResumeReadBackpressure(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS PTY test only runs on darwin")
	}

	tmpDir := shortTempDir(t)
	sockPath := filepath.Join(tmpDir, "run", "pty.sock")
	d := NewDaemon(sockPath, DefaultScrollbackBytes, "")
	if err := d.Start(); err != nil {
		t.Fatalf("daemon.Start: %v", err)
	}
	defer d.Shutdown()

	c := dialTestClient(t, sockPath)
	defer c.conn.Close()

	createResp := c.rpc(t, map[string]any{
		"op":      "create",
		"id":      "sess-bp",
		"command": "/bin/sh",
		"args":    []string{"-c", `echo START_BP; sleep 0.2; echo AFTER_PAUSE; sleep 10`},
	})
	if ok, _ := createResp["ok"].(bool); !ok {
		t.Fatalf("create failed: %v", createResp)
	}
	_ = c.rpc(t, map[string]any{"op": "attach", "id": "sess-bp", "last_cursor": 0})

	// Wait for START_BP, then pause_read.
	var buf bytes.Buffer
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(buf.String(), "START_BP") && time.Now().Before(deadline) {
		f := c.readFrameTimeout(t, time.Until(deadline))
		if f.Type == FrameStdout || f.Type == FrameReplayChunk {
			_, _, raw, err := DecodeDataPayload(f.Payload)
			if err == nil {
				buf.Write(raw)
			}
		}
	}

	pauseResp := c.rpc(t, map[string]any{"op": "pause_read", "id": "sess-bp"})
	if ok, _ := pauseResp["ok"].(bool); !ok {
		t.Fatalf("pause_read failed: %v", pauseResp)
	}
	// Resume read and verify AFTER_PAUSE arrives cleanly without loss.
	resumeResp := c.rpc(t, map[string]any{"op": "resume_read", "id": "sess-bp"})
	if ok, _ := resumeResp["ok"].(bool); !ok {
		t.Fatalf("resume_read failed: %v", resumeResp)
	}

	deadline = time.Now().Add(5 * time.Second)
	for !strings.Contains(buf.String(), "AFTER_PAUSE") && time.Now().Before(deadline) {
		f := c.readFrameTimeout(t, time.Until(deadline))
		if f.Type == FrameStdout || f.Type == FrameReplayChunk {
			_, _, raw, err := DecodeDataPayload(f.Payload)
			if err == nil {
				buf.Write(raw)
			}
		}
	}
	if !strings.Contains(buf.String(), "AFTER_PAUSE") {
		t.Fatalf("expected AFTER_PAUSE after resume_read, got:\n%s", buf.String())
	}
	_ = c.rpc(t, map[string]any{"op": "kill", "id": "sess-bp"})
}

func TestBuildNativeArm64BinaryAndChildUname(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin arm64 native build check only runs on macOS")
	}
	// Check if host supports arm64 (Apple Silicon).
	out, err := exec.Command("sysctl", "-n", "hw.optional.arm64").Output()
	if err != nil || strings.TrimSpace(string(out)) != "1" {
		t.Skip("skipping Apple Silicon native arm64 check on non-arm64 host")
	}

	tmpDir := shortTempDir(t)
	binPath := filepath.Join(tmpDir, "pty-daemon")

	buildCmd := exec.Command("go", "build", "-buildvcs=false", "-trimpath", "-ldflags=-s -w", "-o", binPath, ".")
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=darwin", "GOARCH=arm64")
	if bOut, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build arm64 failed: %v\n%s", err, string(bOut))
	}

	fileOut, err := exec.Command("file", binPath).CombinedOutput()
	if err != nil {
		t.Fatalf("file command failed: %v", err)
	}
	fileStr := string(fileOut)
	if !strings.Contains(fileStr, "arm64") || strings.Contains(fileStr, "x86_64") {
		t.Fatalf("expected pure arm64 Mach-O binary, got: %s", fileStr)
	}

	// Launch the native arm64 binary and assert a spawned PTY child reports uname -m == arm64.
	// Note: when `go test` itself runs under Rosetta (darwin/amd64), macOS XNU can carry the
	// parent's x86_64 universal-binary preference into universal child executables like /bin/sh
	// unless launched via `/usr/bin/arch -arm64` (matching native launchd / arm64 Node launch).
	sockPath := filepath.Join(tmpDir, "run", "pty.sock")
	var daemonCmd *exec.Cmd
	if runtime.GOARCH != "arm64" {
		daemonCmd = exec.Command("/usr/bin/arch", "-arm64", binPath, "-socket", sockPath)
	} else {
		daemonCmd = exec.Command(binPath, "-socket", sockPath)
	}
	var daemonLogs bytes.Buffer
	daemonCmd.Stdout = &daemonLogs
	daemonCmd.Stderr = &daemonLogs
	if err := daemonCmd.Start(); err != nil {
		t.Fatalf("start arm64 pty-daemon: %v", err)
	}
	defer func() {
		_ = daemonCmd.Process.Signal(os.Interrupt)
		done := make(chan error, 1)
		go func() { done <- daemonCmd.Wait() }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			_ = daemonCmd.Process.Kill()
			<-done
		}
		if t.Failed() {
			t.Logf("arm64 daemon logs:\n%s", daemonLogs.String())
		}
	}()

	// Wait for socket and pty.secret to come up.
	var c *testClient
	secretPath := filepath.Join(filepath.Dir(sockPath), "pty.secret")
	waitDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(waitDeadline) {
		if _, sErr := os.Stat(secretPath); sErr == nil {
			conn, err := net.DialTimeout("unix", sockPath, 200*time.Millisecond)
			if err == nil {
				c = &testClient{conn: conn}
				rawSecret, rErr := os.ReadFile(secretPath)
				if rErr != nil {
					t.Fatalf("read arm64 pty.secret: %v", rErr)
				}
				authResp := c.rpc(t, map[string]any{"op": "auth", "token": strings.TrimSpace(string(rawSecret))})
				if ok, _ := authResp["ok"].(bool); !ok {
					t.Fatalf("arm64 auth failed: %v", authResp)
				}
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if c == nil {
		t.Fatalf("arm64 pty-daemon did not open socket %s", sockPath)
	}
	defer c.conn.Close()

	ping := c.rpc(t, map[string]any{"op": "ping"})
	if ping["arch"] != "arm64" {
		t.Fatalf("expected daemon ping arch=arm64, got %v", ping["arch"])
	}

	createResp := c.rpc(t, map[string]any{
		"op":      "create",
		"id":      "uname-check",
		"command": "/bin/sh",
		"args":    []string{"-c", "echo ARCH=$(uname -m)"},
	})
	if ok, _ := createResp["ok"].(bool); !ok {
		t.Fatalf("create uname-check failed: %v", createResp)
	}
	_ = c.rpc(t, map[string]any{"op": "attach", "id": "uname-check", "last_cursor": 0})

	var buf bytes.Buffer
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(buf.String(), "ARCH=arm64") && time.Now().Before(deadline) {
		_ = c.conn.SetReadDeadline(deadline)
		f, err := ReadFrame(c.conn)
		if err != nil {
			t.Fatalf("ReadFrame failed (%v); collected=%q", err, buf.String())
		}
		if f.Type == FrameStdout || f.Type == FrameReplayChunk {
			_, _, raw, err := DecodeDataPayload(f.Payload)
			if err == nil {
				buf.Write(raw)
			}
		} else if f.Type == FrameCtrl {
			t.Logf("ctrl frame: %s", string(f.Payload))
		}
	}
	if !strings.Contains(buf.String(), "ARCH=arm64") {
		t.Fatalf("expected PTY child uname -m == arm64 (no Rosetta inheritance), got:\n%s", buf.String())
	}
}

func TestDaemonAuthObserverEnforcementAndExitedSessionGC(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS PTY test only runs on darwin")
	}

	tmpDir := shortTempDir(t)
	runDir := filepath.Join(tmpDir, "run")
	sockPath := filepath.Join(runDir, "pty.sock")

	d := NewDaemon(sockPath, MinScrollbackBytes, "")
	d.exitedTTL = 80 * time.Millisecond
	if err := d.Start(); err != nil {
		t.Fatalf("daemon.Start: %v", err)
	}
	defer d.Shutdown()

	// 1. Secret file must be 0600.
	secretInfo, err := os.Lstat(filepath.Join(runDir, "pty.secret"))
	if err != nil {
		t.Fatalf("lstat pty.secret: %v", err)
	}
	if perm := secretInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected pty.secret perm 0600, got %04o", perm)
	}

	// 2. Unauthenticated client must be rejected on ping, create, and wrong auth token.
	unauth := dialRawTestClient(t, sockPath)
	defer unauth.conn.Close()
	pingUnauth := unauth.rpc(t, map[string]any{"op": "ping"})
	if ok, _ := pingUnauth["ok"].(bool); ok || pingUnauth["code"] != "unauthorized" {
		t.Fatalf("expected unauthorized on unauthenticated ping, got: %v", pingUnauth)
	}
	badAuth := unauth.rpc(t, map[string]any{"op": "auth", "token": "wrong-secret"})
	if ok, _ := badAuth["ok"].(bool); ok || badAuth["code"] != "unauthorized" {
		t.Fatalf("expected unauthorized on wrong token, got: %v", badAuth)
	}

	// 3. Authenticated interactive client creates a session; observer client cannot mutate it.
	ctl := dialTestClient(t, sockPath)
	defer ctl.conn.Close()
	createResp := ctl.rpc(t, map[string]any{
		"op":      "create",
		"id":      "obs-guard",
		"command": "/bin/sh",
		"args":    []string{"-c", "echo OBS_READY; sleep 10"},
	})
	if ok, _ := createResp["ok"].(bool); !ok {
		t.Fatalf("create obs-guard failed: %v", createResp)
	}

	obs := dialTestClient(t, sockPath)
	defer obs.conn.Close()
	attResp := obs.rpc(t, map[string]any{
		"op":          "attach",
		"id":          "obs-guard",
		"last_cursor": 0,
		"mode":        "observer",
	})
	if ok, _ := attResp["ok"].(bool); !ok {
		t.Fatalf("observer attach failed: %v", attResp)
	}
	for _, opReq := range []map[string]any{
		{"op": "resize", "id": "obs-guard", "cols": 90, "rows": 30},
		{"op": "signal", "id": "obs-guard", "signal": "SIGINT"},
		{"op": "kill", "id": "obs-guard"},
		{"op": "pause_read", "id": "obs-guard"},
	} {
		r := obs.rpc(t, opReq)
		if ok, _ := r["ok"].(bool); ok || r["code"] != "observer_read_only" {
			t.Fatalf("expected observer_read_only for %v, got: %v", opReq["op"], r)
		}
	}
	_ = ctl.rpc(t, map[string]any{"op": "kill", "id": "obs-guard"})

	// 4. Exited session TTL GC reaps unattached exited sessions after TTL expires.
	shortResp := ctl.rpc(t, map[string]any{
		"op":      "create",
		"id":      "exited-ttl",
		"command": "/bin/sh",
		"args":    []string{"-c", "echo DONE_FAST"},
	})
	if ok, _ := shortResp["ok"].(bool); !ok {
		t.Fatalf("create exited-ttl failed: %v", shortResp)
	}
	// Wait for child exit + TTL window.
	time.Sleep(220 * time.Millisecond)
	reaped := d.reapExitedSessions(time.Now().UTC())
	if reaped < 1 {
		t.Fatalf("expected reapExitedSessions >= 1, got %d", reaped)
	}
	listAfter := ctl.rpc(t, map[string]any{"op": "list"})
	for _, item := range listAfter["sessions"].([]any) {
		if item.(map[string]any)["id"] == "exited-ttl" {
			t.Fatalf("expected exited-ttl to be reaped after TTL")
		}
	}
}
