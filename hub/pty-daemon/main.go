package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	DaemonVersion             = "1.0"
	ReplayChunkSize           = 32 * 1024
	BatchFlushBytes           = 32 * 1024
	BatchFlushWindow          = 10 * time.Millisecond
	MaxConnOutBytes           = 64 * 1024 * 1024 // 64 MiB safety cap per client connection
	MaxPendingLiveBuf         = 16 * 1024 * 1024 // 16 MiB safety cap while a single attach replays
	MaxSessionStdinBuf        = 4 * 1024 * 1024  // 4 MiB async stdin queue cap per session
	MaxClientConns            = 256              // Hard cap on concurrent Unix socket connections
	MaxActiveSessions         = 64               // Hard cap on concurrent live PTY sessions
	MaxExitedRetainedSessions = 24               // Max exited sessions retained for post-exit replay
	ExitedSessionRetentionTTL = 30 * time.Minute // Exited session scrollback retention TTL
)

type liveChunk struct {
	startCursor uint64
	endCursor   uint64
	data        []byte
}

type subscriber struct {
	conn         *clientConn
	sessionID    string
	mode         string
	replaying    bool
	snapCursor   uint64
	pending      []liveChunk
	pendingBytes int
	closed       bool
}

type ptySession struct {
	id              string
	command         string
	args            []string
	cwd             string
	scrollbackBytes int
	createdAt       time.Time

	proc       *ptyProcess
	writeMu    sync.Mutex
	stdinMu    sync.Mutex
	stdinCond  *sync.Cond
	stdinQueue [][]byte
	stdinBytes int
	stdinStop  bool

	mu           sync.Mutex
	ring         *RingBuffer
	cols         int
	rows         int
	exited       bool
	exitedAt     time.Time
	exitCode     *int
	lastOutputAt time.Time
	updatedAt    time.Time
	subs         map[*clientConn]*subscriber

	pauseMu     sync.Mutex
	pauseCond   *sync.Cond
	pausedConns map[*clientConn]struct{}
	closed      bool

	doneCh chan struct{}
}

func newPTYSession(id, command string, args []string, cwd string, env map[string]string, cols, rows, scrollbackBytes int) (*ptySession, error) {
	if cols <= 0 {
		cols = 120
	}
	if rows <= 0 {
		rows = 36
	}
	if cols > 1000 {
		cols = 1000
	}
	if rows > 1000 {
		rows = 1000
	}
	if scrollbackBytes <= 0 {
		scrollbackBytes = DefaultScrollbackBytes
	}

	proc, err := startPTYProcess(command, args, cwd, env, cols, rows)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	argsCopy := make([]string, len(args))
	copy(argsCopy, args)

	s := &ptySession{
		id:              id,
		command:         command,
		args:            argsCopy,
		cwd:             cwd,
		scrollbackBytes: scrollbackBytes,
		createdAt:       now,
		proc:            proc,
		ring:            NewRingBuffer(scrollbackBytes),
		cols:            cols,
		rows:            rows,
		lastOutputAt:    now,
		updatedAt:       now,
		subs:            make(map[*clientConn]*subscriber),
		pausedConns:     make(map[*clientConn]struct{}),
		doneCh:          make(chan struct{}),
	}
	s.pauseCond = sync.NewCond(&s.pauseMu)
	s.stdinCond = sync.NewCond(&s.stdinMu)
	s.startIO()
	return s, nil
}

func (s *ptySession) infoLocked() SessionInfo {
	var code *int
	if s.exitCode != nil {
		v := *s.exitCode
		code = &v
	}
	sem := "running"
	if s.exited {
		sem = "exited"
	} else if time.Since(s.lastOutputAt) > 2*time.Second {
		sem = "idle_waiting"
	}
	return SessionInfo{
		ID:              s.id,
		PID:             s.proc.pid,
		Command:         s.command,
		Args:            s.args,
		Cwd:             s.cwd,
		Cols:            s.cols,
		Rows:            s.rows,
		Cursor:          s.ring.Cursor(),
		ValidStart:      s.ring.ValidStart(),
		ScrollbackBytes: s.ring.Capacity(),
		Exited:          s.exited,
		ExitCode:        code,
		SemanticState:   sem,
		CreatedAt:       s.createdAt.Format(time.RFC3339Nano),
		UpdatedAt:       s.updatedAt.Format(time.RFC3339Nano),
	}
}

func (s *ptySession) Info() SessionInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.infoLocked()
}

func (s *ptySession) startIO() {
	rawCh := make(chan []byte, 2)

	// Non-blocking stdin writer goroutine: prevents a SIGSTOP'd child PTY from stalling serveConn.
	go s.stdinWriterLoop()

	// Reader goroutine: reads master fd and respects kernel-level backpressure via pauseCond.
	go func() {
		defer close(rawCh)
		buf := make([]byte, BatchFlushBytes)
		for {
			s.pauseMu.Lock()
			for len(s.pausedConns) > 0 && !s.closed {
				s.pauseCond.Wait()
			}
			isClosed := s.closed
			s.pauseMu.Unlock()
			if isClosed {
				return
			}

			n, err := s.proc.master.Read(buf)
			if n > 0 {
				cp := make([]byte, n)
				copy(cp, buf[:n])
				rawCh <- cp
			}
			if err != nil {
				return
			}
		}
	}()

	// Batcher & exit reaper goroutine: coalesces bursts over 10ms or 32KB, 0 timers when idle.
	go func() {
		defer close(s.doneCh)

		acc := make([]byte, 0, BatchFlushBytes)
		var timer *time.Timer
		var timerC <-chan time.Time

		stopTimer := func() {
			if timer != nil {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
			}
			timerC = nil
		}

		flush := func() {
			stopTimer()
			if len(acc) == 0 {
				return
			}
			s.publishOutput(acc)
			acc = acc[:0]
		}

	loop:
		for {
			select {
			case chunk, ok := <-rawCh:
				if !ok {
					flush()
					break loop
				}
				acc = append(acc, chunk...)
				if len(acc) >= BatchFlushBytes {
					flush()
				} else if timerC == nil {
					if timer == nil {
						timer = time.NewTimer(BatchFlushWindow)
					} else {
						timer.Reset(BatchFlushWindow)
					}
					timerC = timer.C
				}
			case <-timerC:
				timerC = nil
				flush()
			}
		}
		stopTimer()

		exitCode, _ := s.proc.Wait()
		_ = s.proc.CloseMaster()
		s.stopStdinQueue()

		nowExit := time.Now().UTC()
		s.mu.Lock()
		s.exited = true
		s.exitedAt = nowExit
		code := exitCode
		s.exitCode = &code
		s.updatedAt = nowExit
		cur := s.ring.Cursor()
		exitFrame, _ := EncodeCtrlFrame(map[string]any{
			"op":        "exited",
			"id":        s.id,
			"exit_code": exitCode,
			"cursor":    cur,
		})
		for _, sub := range s.subs {
			if !sub.replaying && !sub.closed && exitFrame != nil {
				sub.conn.enqueue(exitFrame)
			}
		}
		s.mu.Unlock()
	}()
}

func (s *ptySession) publishOutput(data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()

	startCursor := s.ring.Cursor()
	endCursor := s.ring.Append(data)
	now := time.Now().UTC()
	s.lastOutputAt = now
	s.updatedAt = now

	if len(s.subs) == 0 {
		return
	}

	var encodedLive []byte
	for _, sub := range s.subs {
		if sub.closed {
			continue
		}
		if sub.replaying {
			if sub.pendingBytes+len(data) <= MaxPendingLiveBuf {
				cp := make([]byte, len(data))
				copy(cp, data)
				sub.pending = append(sub.pending, liveChunk{
					startCursor: startCursor,
					endCursor:   endCursor,
					data:        cp,
				})
				sub.pendingBytes += len(cp)
			}
			continue
		}
		if encodedLive == nil {
			encodedLive = EncodeDataFrame(FrameStdout, s.id, endCursor, data)
		}
		sub.conn.enqueue(encodedLive)
	}
}

func (s *ptySession) stopStdinQueue() {
	s.stdinMu.Lock()
	s.stdinStop = true
	s.stdinQueue = nil
	s.stdinBytes = 0
	s.stdinCond.Broadcast()
	s.stdinMu.Unlock()
}

func (s *ptySession) stdinWriterLoop() {
	for {
		s.stdinMu.Lock()
		for len(s.stdinQueue) == 0 && !s.stdinStop {
			s.stdinCond.Wait()
		}
		if s.stdinStop {
			s.stdinMu.Unlock()
			return
		}
		batch := s.stdinQueue
		s.stdinQueue = nil
		s.stdinBytes = 0
		s.stdinMu.Unlock()

		s.writeMu.Lock()
		for _, chunk := range batch {
			rem := chunk
			for len(rem) > 0 {
				n, err := s.proc.master.Write(rem)
				if err != nil {
					s.writeMu.Unlock()
					s.stopStdinQueue()
					return
				}
				rem = rem[n:]
			}
		}
		s.writeMu.Unlock()
	}
}

func (s *ptySession) WriteStdin(data []byte) error {
	if len(data) == 0 {
		return nil
	}
	s.mu.Lock()
	exited := s.exited
	s.mu.Unlock()
	if exited {
		return errors.New("session already exited")
	}

	s.stdinMu.Lock()
	defer s.stdinMu.Unlock()
	if s.stdinStop {
		return errors.New("session stdin closed")
	}
	if s.stdinBytes+len(data) > MaxSessionStdinBuf {
		return errors.New("session stdin buffer full")
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	s.stdinQueue = append(s.stdinQueue, cp)
	s.stdinBytes += len(cp)
	s.stdinCond.Signal()
	return nil
}

func (s *ptySession) isObserverConn(conn *clientConn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	sub, ok := s.subs[conn]
	return ok && !sub.closed && sub.mode == "observer"
}

func (s *ptySession) canReapExited(now time.Time, ttl time.Duration) (exited bool, exitedAt time.Time, reapable bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.exited {
		return false, time.Time{}, false
	}
	hasActiveSubs := false
	for _, sub := range s.subs {
		if !sub.closed {
			hasActiveSubs = true
			break
		}
	}
	if hasActiveSubs {
		return true, s.exitedAt, false
	}
	return true, s.exitedAt, ttl <= 0 || (!s.exitedAt.IsZero() && now.Sub(s.exitedAt) >= ttl)
}

func (s *ptySession) releaseScrollback() {
	s.mu.Lock()
	s.ring = NewRingBuffer(MinScrollbackBytes)
	s.mu.Unlock()
}

func (s *ptySession) Resize(cols, rows int) error {
	if cols < 1 || rows < 1 || cols > 1000 || rows > 1000 {
		return fmt.Errorf("invalid terminal dimensions: %dx%d", cols, rows)
	}
	s.mu.Lock()
	if s.exited {
		s.mu.Unlock()
		return errors.New("session already exited")
	}
	s.cols = cols
	s.rows = rows
	s.updatedAt = time.Now().UTC()
	s.mu.Unlock()
	return s.proc.Resize(cols, rows)
}

func (s *ptySession) Signal(sig syscall.Signal) error {
	s.mu.Lock()
	if s.exited {
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()
	return s.proc.Signal(sig)
}

func (s *ptySession) SetPaused(conn *clientConn, paused bool) {
	s.pauseMu.Lock()
	if paused {
		s.pausedConns[conn] = struct{}{}
	} else {
		delete(s.pausedConns, conn)
		if len(s.pausedConns) == 0 {
			s.pauseCond.Broadcast()
		}
	}
	s.pauseMu.Unlock()
}

func (s *ptySession) Detach(conn *clientConn) {
	s.mu.Lock()
	if sub, ok := s.subs[conn]; ok {
		sub.closed = true
		sub.pending = nil
		delete(s.subs, conn)
	}
	s.mu.Unlock()
	s.SetPaused(conn, false)
}

func (s *ptySession) Attach(conn *clientConn, reqID string, lastCursor uint64, mode string) {
	if mode != "observer" {
		mode = "interactive"
	}

	s.mu.Lock()
	replayData, replayStart, snapCursor, validStart, truncated := s.ring.Snapshot(lastCursor)
	if old, exists := s.subs[conn]; exists {
		old.closed = true
		old.pending = nil
	}
	sub := &subscriber{
		conn:       conn,
		sessionID:  s.id,
		mode:       mode,
		replaying:  true,
		snapCursor: snapCursor,
	}
	s.subs[conn] = sub
	info := s.infoLocked()

	respFrame, _ := EncodeCtrlFrame(map[string]any{
		"req_id":  reqID,
		"op":      "attach",
		"ok":      true,
		"session": info,
	})
	if respFrame != nil {
		conn.enqueue(respFrame)
	}
	s.mu.Unlock()

	// Stream replay snapshot asynchronously when large so serveConn is never head-of-line blocked.
	if len(replayData) > ReplayChunkSize {
		go s.finishAttachReplay(conn, sub, replayData, replayStart, snapCursor, validStart, truncated)
		return
	}
	s.finishAttachReplay(conn, sub, replayData, replayStart, snapCursor, validStart, truncated)
}

func (s *ptySession) finishAttachReplay(
	conn *clientConn,
	sub *subscriber,
	replayData []byte,
	replayStart uint64,
	snapCursor uint64,
	validStart uint64,
	truncated bool,
) {
	// Stream replay snapshot in 32 KiB chunks without holding session.mu.
	for off := 0; off < len(replayData); off += ReplayChunkSize {
		end := off + ReplayChunkSize
		if end > len(replayData) {
			end = len(replayData)
		}
		chunkEnd := replayStart + uint64(end)
		conn.enqueue(EncodeDataFrame(FrameReplayChunk, s.id, chunkEnd, replayData[off:end]))
	}

	// Atomically emit replay_end, drain buffered live chunks strictly after snapCursor,
	// and flip subscriber to live mode.
	s.mu.Lock()
	defer s.mu.Unlock()
	if sub.closed || s.subs[conn] != sub {
		return
	}

	hadPending := len(sub.pending) > 0
	replayExited := s.exited && !hadPending
	var replayExitCode *int
	if replayExited && s.exitCode != nil {
		v := *s.exitCode
		replayExitCode = &v
	}

	replayEndFrame, _ := EncodeCtrlFrame(map[string]any{
		"op":          "replay_end",
		"id":          s.id,
		"cursor":      snapCursor,
		"valid_start": validStart,
		"cols":        s.cols,
		"rows":        s.rows,
		"exited":      replayExited,
		"exit_code":   replayExitCode,
		"truncated":   truncated,
	})
	if replayEndFrame != nil {
		conn.enqueue(replayEndFrame)
	}

	lastSent := snapCursor
	for _, lc := range sub.pending {
		if lc.endCursor <= lastSent {
			continue
		}
		chunk := lc.data
		if lc.startCursor < lastSent {
			skip := int(lastSent - lc.startCursor)
			if skip >= len(chunk) {
				continue
			}
			chunk = chunk[skip:]
		}
		conn.enqueue(EncodeDataFrame(FrameStdout, s.id, lc.endCursor, chunk))
		lastSent = lc.endCursor
	}
	sub.pending = nil
	sub.pendingBytes = 0
	sub.replaying = false

	if s.exited && hadPending {
		var code int
		if s.exitCode != nil {
			code = *s.exitCode
		}
		exitFrame, _ := EncodeCtrlFrame(map[string]any{
			"op":        "exited",
			"id":        s.id,
			"exit_code": code,
			"cursor":    lastSent,
		})
		if exitFrame != nil {
			conn.enqueue(exitFrame)
		}
	}
}

func (s *ptySession) Kill(grace time.Duration) {
	if grace <= 0 {
		grace = 300 * time.Millisecond
	}
	// Release any paused readers so EOF/exit can drain cleanly.
	s.pauseMu.Lock()
	clear(s.pausedConns)
	s.pauseCond.Broadcast()
	s.pauseMu.Unlock()

	s.mu.Lock()
	alreadyExited := s.exited
	s.mu.Unlock()
	if alreadyExited {
		return
	}

	_ = s.proc.Signal(syscall.SIGTERM)
	select {
	case <-s.doneCh:
		return
	case <-time.After(grace):
	}

	_ = s.proc.Signal(syscall.SIGKILL)
	select {
	case <-s.doneCh:
		return
	case <-time.After(500 * time.Millisecond):
	}

	// Last-resort unblock if a grandchild held slave open.
	s.pauseMu.Lock()
	s.closed = true
	s.pauseCond.Broadcast()
	s.pauseMu.Unlock()
	s.stopStdinQueue()
	_ = s.proc.CloseMaster()
}

type clientConn struct {
	netConn net.Conn
	daemon  *Daemon
	authed  atomic.Bool

	outMu    sync.Mutex
	outCond  *sync.Cond
	outQueue [][]byte
	outBytes int
	closed   bool
}

func newClientConn(c net.Conn, d *Daemon) *clientConn {
	cc := &clientConn{
		netConn: c,
		daemon:  d,
	}
	cc.outCond = sync.NewCond(&cc.outMu)
	go cc.writeLoop()
	return cc
}

func (c *clientConn) enqueue(frame []byte) {
	if len(frame) == 0 {
		return
	}
	c.outMu.Lock()
	if c.closed {
		c.outMu.Unlock()
		return
	}
	if c.outBytes+len(frame) > MaxConnOutBytes {
		// Dead/stalled client: disconnect client only, NEVER touch PTY sessions.
		c.closed = true
		c.outQueue = nil
		c.outBytes = 0
		c.outCond.Broadcast()
		c.outMu.Unlock()
		_ = c.netConn.Close()
		return
	}
	c.outQueue = append(c.outQueue, frame)
	c.outBytes += len(frame)
	c.outCond.Signal()
	c.outMu.Unlock()
}

func (c *clientConn) writeLoop() {
	for {
		c.outMu.Lock()
		for len(c.outQueue) == 0 && !c.closed {
			c.outCond.Wait()
		}
		if c.closed && len(c.outQueue) == 0 {
			c.outMu.Unlock()
			return
		}
		batch := c.outQueue
		c.outQueue = nil
		c.outBytes = 0
		c.outMu.Unlock()

		for _, frame := range batch {
			if err := writeAll(c.netConn, frame); err != nil {
				c.close()
				return
			}
		}
	}
}

func writeAll(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		data = data[n:]
	}
	return nil
}

func (c *clientConn) close() {
	c.outMu.Lock()
	if !c.closed {
		c.closed = true
		c.outCond.Broadcast()
	}
	c.outMu.Unlock()
	_ = c.netConn.Close()
}

func (c *clientConn) sendCtrl(v any) {
	if b, err := EncodeCtrlFrame(v); err == nil {
		c.enqueue(b)
	}
}

func (c *clientConn) sendError(reqID, sessionID, code, message string) {
	resp := map[string]any{
		"op":      "error",
		"ok":      false,
		"code":    code,
		"message": message,
	}
	if reqID != "" {
		resp["req_id"] = reqID
	}
	if sessionID != "" {
		resp["id"] = sessionID
	}
	c.sendCtrl(resp)
}

type Daemon struct {
	socketPath        string
	secretFile        string
	authSecret        string
	pidFile           string
	defaultScrollback int
	exitedTTL         time.Duration
	maxActiveSessions int
	maxExitedRetained int
	startedAt         time.Time

	mu       sync.Mutex
	listener net.Listener
	sessions map[string]*ptySession
	conns    map[*clientConn]struct{}
	stopCh   chan struct{}
	stopping bool
}

func defaultSecretPathForSocket(socketPath string) string {
	if env := strings.TrimSpace(os.Getenv("PTY_DAEMON_SECRET_FILE")); env != "" {
		return env
	}
	return filepath.Join(filepath.Dir(socketPath), "pty.secret")
}

func NewDaemon(socketPath string, defaultScrollback int, pidFile string) *Daemon {
	if defaultScrollback <= 0 {
		defaultScrollback = DefaultScrollbackBytes
	}
	return &Daemon{
		socketPath:        socketPath,
		secretFile:        defaultSecretPathForSocket(socketPath),
		pidFile:           pidFile,
		defaultScrollback: defaultScrollback,
		exitedTTL:         ExitedSessionRetentionTTL,
		maxActiveSessions: MaxActiveSessions,
		maxExitedRetained: MaxExitedRetainedSessions,
		startedAt:         time.Now(),
		sessions:          make(map[string]*ptySession),
		conns:             make(map[*clientConn]struct{}),
		stopCh:            make(chan struct{}),
	}
}

func (d *Daemon) ensureAuthSecret() error {
	secretPath := strings.TrimSpace(d.secretFile)
	if secretPath == "" {
		secretPath = defaultSecretPathForSocket(d.socketPath)
		d.secretFile = secretPath
	}
	if err := os.MkdirAll(filepath.Dir(secretPath), 0o700); err != nil {
		return fmt.Errorf("mkdir secret dir: %w", err)
	}
	if fi, err := os.Lstat(secretPath); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
			return fmt.Errorf("refusing non-regular secret path %s", secretPath)
		}
		if raw, rErr := os.ReadFile(secretPath); rErr == nil {
			tok := strings.TrimSpace(string(raw))
			if len(tok) >= 32 {
				_ = os.Chmod(secretPath, 0o600)
				d.authSecret = tok
				return nil
			}
		}
	}
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Errorf("generate pty secret: %w", err)
	}
	tok := hex.EncodeToString(buf[:])
	tmpPath := fmt.Sprintf("%s.tmp.%d", secretPath, os.Getpid())
	oldMask := syscall.Umask(0o077)
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	syscall.Umask(oldMask)
	if err != nil {
		return fmt.Errorf("create temp secret %s: %w", tmpPath, err)
	}
	if _, err := f.WriteString(tok + "\n"); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("write temp secret: %w", err)
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("chmod temp secret: %w", err)
	}
	_ = f.Close()
	if err := os.Rename(tmpPath, secretPath); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("rename secret %s: %w", secretPath, err)
	}
	d.authSecret = tok
	return nil
}

func (d *Daemon) Start() error {
	if len(d.socketPath) >= 104 {
		return fmt.Errorf("unix socket path too long (%d bytes, max 103 on darwin): %s", len(d.socketPath), d.socketPath)
	}
	dir := filepath.Dir(d.socketPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("mkdir socket dir %s: %w", dir, err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return fmt.Errorf("chmod 0700 socket dir %s: %w", dir, err)
	}

	// Refuse to clobber an active daemon or non-socket file/symlink; clean up stale socket files safely via Lstat.
	if fi, err := os.Lstat(d.socketPath); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 || fi.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("refusing to remove non-socket path %s (mode=%v)", d.socketPath, fi.Mode())
		}
		if probe, dialErr := net.DialTimeout("unix", d.socketPath, 300*time.Millisecond); dialErr == nil {
			_ = probe.Close()
			return fmt.Errorf("pty-daemon already listening on %s", d.socketPath)
		}
		_ = os.Remove(d.socketPath)
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("lstat socket %s: %w", d.socketPath, err)
	}

	if err := d.ensureAuthSecret(); err != nil {
		return err
	}

	oldMask := syscall.Umask(0o077)
	ln, err := net.Listen("unix", d.socketPath)
	syscall.Umask(oldMask)
	if err != nil {
		return fmt.Errorf("listen unix %s: %w", d.socketPath, err)
	}
	if err := os.Chmod(d.socketPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(d.socketPath)
		return fmt.Errorf("chmod 0600 socket %s: %w", d.socketPath, err)
	}

	d.mu.Lock()
	d.listener = ln
	d.mu.Unlock()

	if d.pidFile != "" {
		_ = os.MkdirAll(filepath.Dir(d.pidFile), 0o700)
		_ = os.WriteFile(d.pidFile, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600)
	}

	go d.acceptLoop(ln)
	go d.gcLoop()
	return nil
}

func (d *Daemon) gcLoop() {
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-d.stopCh:
			return
		case now := <-ticker.C:
			d.reapExitedSessions(now.UTC())
		}
	}
}

func (d *Daemon) reapExitedSessions(now time.Time) int {
	d.mu.Lock()
	type exitedCandidate struct {
		id       string
		sess     *ptySession
		exitedAt time.Time
		expired  bool
	}
	candidates := make([]exitedCandidate, 0)
	for id, s := range d.sessions {
		exited, exitedAt, expired := s.canReapExited(now, d.exitedTTL)
		if exited {
			candidates = append(candidates, exitedCandidate{
				id:       id,
				sess:     s,
				exitedAt: exitedAt,
				expired:  expired,
			})
		}
	}
	var evicted []*ptySession
	kept := make([]exitedCandidate, 0, len(candidates))
	for _, c := range candidates {
		if c.expired {
			delete(d.sessions, c.id)
			evicted = append(evicted, c.sess)
		} else {
			kept = append(kept, c)
		}
	}
	maxRetained := d.maxExitedRetained
	if maxRetained <= 0 {
		maxRetained = MaxExitedRetainedSessions
	}
	if len(kept) > maxRetained {
		sort.Slice(kept, func(i, j int) bool {
			return kept[i].exitedAt.Before(kept[j].exitedAt)
		})
		excess := len(kept) - maxRetained
		for i := 0; i < excess; i++ {
			// Only evict if zero active subscribers remain.
			_, _, noSubs := kept[i].sess.canReapExited(now, 0)
			if noSubs {
				delete(d.sessions, kept[i].id)
				evicted = append(evicted, kept[i].sess)
			}
		}
	}
	d.mu.Unlock()

	for _, s := range evicted {
		s.releaseScrollback()
	}
	return len(evicted)
}

func (d *Daemon) acceptLoop(ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			d.mu.Lock()
			stopping := d.stopping
			d.mu.Unlock()
			if stopping || errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		d.mu.Lock()
		if len(d.conns) >= MaxClientConns || d.stopping {
			d.mu.Unlock()
			_ = conn.Close()
			continue
		}
		cc := newClientConn(conn, d)
		d.conns[cc] = struct{}{}
		d.mu.Unlock()
		go d.serveConn(cc)
	}
}

func (d *Daemon) serveConn(cc *clientConn) {
	defer func() {
		// Client disconnect ONLY detaches subscriptions; NEVER kills any PTY session!
		d.detachConnFromAllSessions(cc)
		d.mu.Lock()
		delete(d.conns, cc)
		d.mu.Unlock()
		cc.close()
	}()

	for {
		frame, err := ReadFrame(cc.netConn)
		if err != nil {
			return
		}
		switch frame.Type {
		case FrameCtrl:
			d.handleCtrlFrame(cc, frame.Payload)
		case FrameStdin:
			d.handleStdinFrame(cc, frame.Payload)
		default:
			cc.sendError("", "", "unknown_frame_type", fmt.Sprintf("unsupported frame type %d", frame.Type))
		}
	}
}

func (d *Daemon) detachConnFromAllSessions(cc *clientConn) {
	d.mu.Lock()
	sessions := make([]*ptySession, 0, len(d.sessions))
	for _, s := range d.sessions {
		sessions = append(sessions, s)
	}
	d.mu.Unlock()

	for _, s := range sessions {
		s.Detach(cc)
	}
}

func (d *Daemon) handleStdinFrame(cc *clientConn, payload []byte) {
	if !cc.authed.Load() {
		cc.sendError("", "", "unauthorized", "authentication required before writing stdin")
		return
	}
	sid, raw, err := DecodeStdinPayload(payload)
	if err != nil {
		cc.sendError("", "", "malformed_stdin", err.Error())
		return
	}
	s := d.getSession(sid)
	if s == nil {
		cc.sendError("", sid, "session_not_found", fmt.Sprintf("session %q not found", sid))
		return
	}
	if s.isObserverConn(cc) {
		cc.sendError("", sid, "observer_read_only", "observer connection cannot write stdin")
		return
	}
	if err := s.WriteStdin(raw); err != nil {
		cc.sendError("", sid, "stdin_write_failed", err.Error())
	}
}

func (d *Daemon) handleCtrlFrame(cc *clientConn, payload []byte) {
	var req CtrlRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		cc.sendError("", "", "invalid_json", err.Error())
		return
	}

	if req.Op == "auth" {
		tok := strings.TrimSpace(req.Token)
		expected := d.authSecret
		if len(expected) == 0 || len(tok) != len(expected) || subtle.ConstantTimeCompare([]byte(tok), []byte(expected)) != 1 {
			cc.sendError(req.ReqID, "", "unauthorized", "invalid pty-daemon auth token")
			return
		}
		cc.authed.Store(true)
		cc.sendCtrl(map[string]any{
			"req_id": req.ReqID,
			"op":     "auth",
			"ok":     true,
		})
		return
	}

	if !cc.authed.Load() {
		cc.sendError(req.ReqID, req.ID, "unauthorized", "authentication required (send op=auth first)")
		return
	}

	switch req.Op {
	case "ping":
		d.mu.Lock()
		count := len(d.sessions)
		d.mu.Unlock()
		cc.sendCtrl(map[string]any{
			"req_id":                   req.ReqID,
			"op":                       "ping",
			"ok":                       true,
			"version":                  DaemonVersion,
			"arch":                     runtime.GOARCH,
			"os":                       runtime.GOOS,
			"pid":                      os.Getpid(),
			"default_scrollback_bytes": d.defaultScrollback,
			"uptime_ms":                time.Since(d.startedAt).Milliseconds(),
			"session_count":            count,
		})

	case "list":
		d.mu.Lock()
		snap := make([]*ptySession, 0, len(d.sessions))
		for _, s := range d.sessions {
			snap = append(snap, s)
		}
		d.mu.Unlock()
		list := make([]SessionInfo, 0, len(snap))
		for _, s := range snap {
			list = append(list, s.Info())
		}
		sort.Slice(list, func(i, j int) bool {
			return list[i].CreatedAt < list[j].CreatedAt
		})
		cc.sendCtrl(map[string]any{
			"req_id":   req.ReqID,
			"op":       "list",
			"ok":       true,
			"sessions": list,
		})

	case "create":
		d.reapExitedSessions(time.Now().UTC())
		id := strings.TrimSpace(req.ID)
		if id == "" {
			id = generateSessionID()
		}
		d.mu.Lock()
		_, exists := d.sessions[id]
		snap := make([]*ptySession, 0, len(d.sessions))
		for _, s := range d.sessions {
			snap = append(snap, s)
		}
		maxActive := d.maxActiveSessions
		d.mu.Unlock()
		if exists {
			cc.sendError(req.ReqID, id, "session_exists", fmt.Sprintf("session %q already exists", id))
			return
		}
		if maxActive <= 0 {
			maxActive = MaxActiveSessions
		}
		activeCount := 0
		for _, s := range snap {
			if !s.Info().Exited {
				activeCount++
			}
		}
		if activeCount >= maxActive {
			cc.sendError(req.ReqID, id, "max_sessions_reached", fmt.Sprintf("active session limit (%d) reached", maxActive))
			return
		}
		sb := req.ScrollbackBytes
		if sb <= 0 {
			sb = d.defaultScrollback
		}
		sess, err := newPTYSession(id, req.Command, req.Args, req.Cwd, req.Env, req.Cols, req.Rows, sb)
		if err != nil {
			cc.sendError(req.ReqID, id, "create_failed", err.Error())
			return
		}
		d.mu.Lock()
		if _, dup := d.sessions[id]; dup {
			d.mu.Unlock()
			sess.Kill(100 * time.Millisecond)
			cc.sendError(req.ReqID, id, "session_exists", fmt.Sprintf("session %q already exists", id))
			return
		}
		d.sessions[id] = sess
		d.mu.Unlock()

		cc.sendCtrl(map[string]any{
			"req_id":  req.ReqID,
			"op":      "create",
			"ok":      true,
			"session": sess.Info(),
		})

	case "attach":
		s := d.getSession(req.ID)
		if s == nil {
			cc.sendError(req.ReqID, req.ID, "session_not_found", fmt.Sprintf("session %q not found", req.ID))
			return
		}
		s.Attach(cc, req.ReqID, req.LastCursor, req.Mode)

	case "detach":
		s := d.getSession(req.ID)
		if s != nil {
			s.Detach(cc)
		}
		cc.sendCtrl(map[string]any{
			"req_id": req.ReqID,
			"op":     "detach",
			"ok":     true,
			"id":     req.ID,
		})

	case "resize":
		s := d.getSession(req.ID)
		if s == nil {
			cc.sendError(req.ReqID, req.ID, "session_not_found", fmt.Sprintf("session %q not found", req.ID))
			return
		}
		if s.isObserverConn(cc) {
			cc.sendError(req.ReqID, req.ID, "observer_read_only", "observer connection cannot resize session")
			return
		}
		if err := s.Resize(req.Cols, req.Rows); err != nil {
			cc.sendError(req.ReqID, req.ID, "resize_failed", err.Error())
			return
		}
		cc.sendCtrl(map[string]any{
			"req_id": req.ReqID,
			"op":     "resize",
			"ok":     true,
			"id":     req.ID,
			"cols":   req.Cols,
			"rows":   req.Rows,
		})

	case "signal":
		s := d.getSession(req.ID)
		if s == nil {
			cc.sendError(req.ReqID, req.ID, "session_not_found", fmt.Sprintf("session %q not found", req.ID))
			return
		}
		if s.isObserverConn(cc) {
			cc.sendError(req.ReqID, req.ID, "observer_read_only", "observer connection cannot signal session")
			return
		}
		sigStr, err := decodeSignalField(req.Signal)
		if err != nil {
			cc.sendError(req.ReqID, req.ID, "invalid_signal", err.Error())
			return
		}
		sig, err := parseSignalName(sigStr)
		if err != nil {
			cc.sendError(req.ReqID, req.ID, "invalid_signal", err.Error())
			return
		}
		if err := s.Signal(sig); err != nil {
			cc.sendError(req.ReqID, req.ID, "signal_failed", err.Error())
			return
		}
		cc.sendCtrl(map[string]any{
			"req_id": req.ReqID,
			"op":     "signal",
			"ok":     true,
			"id":     req.ID,
			"signal": sigStr,
		})

	case "kill":
		sCheck := d.getSession(req.ID)
		if sCheck == nil {
			cc.sendError(req.ReqID, req.ID, "session_not_found", fmt.Sprintf("session %q not found", req.ID))
			return
		}
		if sCheck.isObserverConn(cc) {
			cc.sendError(req.ReqID, req.ID, "observer_read_only", "observer connection cannot kill session")
			return
		}
		d.mu.Lock()
		s := d.sessions[req.ID]
		if s != nil && req.Remove {
			delete(d.sessions, req.ID)
		}
		d.mu.Unlock()
		if s == nil {
			cc.sendError(req.ReqID, req.ID, "session_not_found", fmt.Sprintf("session %q not found", req.ID))
			return
		}
		go func(reqCopy CtrlRequest, sess *ptySession) {
			sess.Kill(300 * time.Millisecond)
			if !reqCopy.Remove {
				d.mu.Lock()
				delete(d.sessions, reqCopy.ID)
				d.mu.Unlock()
			}
			sess.releaseScrollback()
			cc.sendCtrl(map[string]any{
				"req_id": reqCopy.ReqID,
				"op":     "kill",
				"ok":     true,
				"id":     reqCopy.ID,
			})
		}(req, s)

	case "pause_read":
		s := d.getSession(req.ID)
		if s == nil {
			if req.ReqID != "" {
				cc.sendError(req.ReqID, req.ID, "session_not_found", fmt.Sprintf("session %q not found", req.ID))
			}
			return
		}
		if s.isObserverConn(cc) {
			if req.ReqID != "" {
				cc.sendError(req.ReqID, req.ID, "observer_read_only", "observer connection cannot pause PTY master")
			}
			return
		}
		s.SetPaused(cc, true)
		if req.ReqID != "" {
			cc.sendCtrl(map[string]any{
				"req_id": req.ReqID,
				"op":     "pause_read",
				"ok":     true,
				"id":     req.ID,
				"paused": true,
			})
		}

	case "resume_read":
		s := d.getSession(req.ID)
		if s == nil {
			if req.ReqID != "" {
				cc.sendError(req.ReqID, req.ID, "session_not_found", fmt.Sprintf("session %q not found", req.ID))
			}
			return
		}
		s.SetPaused(cc, false)
		if req.ReqID != "" {
			cc.sendCtrl(map[string]any{
				"req_id": req.ReqID,
				"op":     "resume_read",
				"ok":     true,
				"id":     req.ID,
				"paused": false,
			})
		}

	default:
		cc.sendError(req.ReqID, req.ID, "unknown_op", fmt.Sprintf("unsupported op %q", req.Op))
	}
}

func (d *Daemon) getSession(id string) *ptySession {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.sessions[id]
}

// Shutdown stops accepting new connections, closes active client sockets,
// and cleanly terminates all managed PTY process groups (used on daemon SIGTERM/teardown).
func (d *Daemon) Shutdown() {
	d.mu.Lock()
	if d.stopping {
		d.mu.Unlock()
		return
	}
	d.stopping = true
	close(d.stopCh)
	ln := d.listener
	conns := make([]*clientConn, 0, len(d.conns))
	for cc := range d.conns {
		conns = append(conns, cc)
	}
	sessions := make([]*ptySession, 0, len(d.sessions))
	for _, s := range d.sessions {
		sessions = append(sessions, s)
	}
	d.mu.Unlock()

	if ln != nil {
		_ = ln.Close()
	}
	for _, cc := range conns {
		cc.close()
	}
	var wg sync.WaitGroup
	for _, s := range sessions {
		wg.Add(1)
		go func(sess *ptySession) {
			defer wg.Done()
			sess.Kill(250 * time.Millisecond)
		}(s)
	}
	wg.Wait()

	if d.socketPath != "" {
		_ = os.Remove(d.socketPath)
	}
	if d.pidFile != "" {
		_ = os.Remove(d.pidFile)
	}
}

func decodeSignalField(raw json.RawMessage) (string, error) {
	if len(raw) == 0 {
		return "SIGINT", nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		if strings.TrimSpace(s) == "" {
			return "SIGINT", nil
		}
		return s, nil
	}
	var num int
	if err := json.Unmarshal(raw, &num); err == nil {
		return strconv.Itoa(num), nil
	}
	return "", errors.New("signal must be a string or integer")
}

func generateSessionID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "pty-" + hex.EncodeToString(b[:])
}

func defaultSocketPath() string {
	if env := strings.TrimSpace(os.Getenv("PTY_DAEMON_SOCKET")); env != "" {
		return env
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "data/run/pty.sock"
	}
	return filepath.Join(cwd, "data", "run", "pty.sock")
}

func main() {
	socketFlag := flag.String("socket", defaultSocketPath(), "Unix domain socket path")
	secretFileFlag := flag.String("secret-file", "", "Optional 0600 shared secret file path (defaults to <socket_dir>/pty.secret)")
	scrollbackFlag := flag.Int("scrollback", DefaultScrollbackBytes, "Default scrollback capacity in bytes per session")
	pidFileFlag := flag.String("pidfile", "", "Optional PID file path")
	versionFlag := flag.Bool("version", false, "Print version and target architecture then exit")
	flag.Parse()

	if *versionFlag {
		fmt.Printf("pty-daemon %s (%s/%s)\n", DaemonVersion, runtime.GOOS, runtime.GOARCH)
		return
	}

	signal.Ignore(syscall.SIGPIPE)

	d := NewDaemon(*socketFlag, *scrollbackFlag, *pidFileFlag)
	if strings.TrimSpace(*secretFileFlag) != "" {
		d.secretFile = strings.TrimSpace(*secretFileFlag)
	}
	if err := d.Start(); err != nil {
		log.Fatalf("pty-daemon start failed: %v", err)
	}
	log.Printf("pty-daemon %s (%s/%s) listening on %s (default_scrollback=%d)",
		DaemonVersion, runtime.GOOS, runtime.GOARCH, *socketFlag, d.defaultScrollback)

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)
	<-sigCh
	d.Shutdown()
}
