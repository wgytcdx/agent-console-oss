//go:build darwin

package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"
)

type winsize struct {
	Row    uint16
	Col    uint16
	Xpixel uint16
	Ypixel uint16
}

func ioctlPtr(fd uintptr, req uintptr, arg unsafe.Pointer) error {
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, req, uintptr(arg))
	if errno != 0 {
		return errno
	}
	return nil
}

func openPTY() (master *os.File, slave *os.File, slaveName string, err error) {
	masterFd, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, "", fmt.Errorf("open /dev/ptmx: %w", err)
	}
	cleanupMaster := func() {
		_ = syscall.Close(masterFd)
	}

	if err := ioctlPtr(uintptr(masterFd), syscall.TIOCPTYGRANT, nil); err != nil {
		cleanupMaster()
		return nil, nil, "", fmt.Errorf("ioctl TIOCPTYGRANT: %w", err)
	}
	if err := ioctlPtr(uintptr(masterFd), syscall.TIOCPTYUNLK, nil); err != nil {
		cleanupMaster()
		return nil, nil, "", fmt.Errorf("ioctl TIOCPTYUNLK: %w", err)
	}

	var nameBuf [128]byte
	if err := ioctlPtr(uintptr(masterFd), syscall.TIOCPTYGNAME, unsafe.Pointer(&nameBuf[0])); err != nil {
		cleanupMaster()
		return nil, nil, "", fmt.Errorf("ioctl TIOCPTYGNAME: %w", err)
	}
	nul := bytes.IndexByte(nameBuf[:], 0)
	if nul <= 0 {
		cleanupMaster()
		return nil, nil, "", errors.New("TIOCPTYGNAME returned empty device path")
	}
	slaveName = string(nameBuf[:nul])

	// Open slave with O_NOCTTY so the daemon process itself does not acquire a controlling tty.
	slaveFd, err := syscall.Open(slaveName, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		cleanupMaster()
		return nil, nil, "", fmt.Errorf("open slave %s: %w", slaveName, err)
	}

	master = os.NewFile(uintptr(masterFd), "/dev/ptmx")
	slave = os.NewFile(uintptr(slaveFd), slaveName)
	return master, slave, slaveName, nil
}

func setPTYWinsize(master *os.File, cols, rows int) error {
	if cols < 1 {
		cols = 80
	}
	if rows < 1 {
		rows = 24
	}
	ws := winsize{
		Row: uint16(rows),
		Col: uint16(cols),
	}
	return ioctlPtr(master.Fd(), syscall.TIOCSWINSZ, unsafe.Pointer(&ws))
}

func getPTYForegroundPGRP(master *os.File) (int, error) {
	var pgid int32
	if err := ioctlPtr(master.Fd(), syscall.TIOCGPGRP, unsafe.Pointer(&pgid)); err != nil {
		return 0, err
	}
	return int(pgid), nil
}

type ptyProcess struct {
	master       *os.File
	slaveName    string
	cmd          *exec.Cmd
	pid          int
	closeOnce    sync.Once
	masterClosed atomic.Bool
}

func startPTYProcess(command string, args []string, cwd string, env map[string]string, cols, rows int) (*ptyProcess, error) {
	if strings.TrimSpace(command) == "" {
		command = os.Getenv("SHELL")
		if command == "" {
			command = "/bin/zsh"
		}
	}
	resolved, err := exec.LookPath(command)
	if err != nil {
		return nil, fmt.Errorf("resolve command %q: %w", command, err)
	}

	master, slave, slaveName, err := openPTY()
	if err != nil {
		return nil, err
	}

	if err := setPTYWinsize(master, cols, rows); err != nil {
		_ = slave.Close()
		_ = master.Close()
		return nil, fmt.Errorf("set initial winsize: %w", err)
	}

	cmd := exec.Command(resolved, args...)
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = mergeEnv(os.Environ(), env)
	cmd.Stdin = slave
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid:  true,
		Setctty: true,
		Ctty:    0,
	}

	if err := cmd.Start(); err != nil {
		_ = slave.Close()
		_ = master.Close()
		return nil, fmt.Errorf("start pty child: %w", err)
	}
	// Close slave fd in parent immediately so master receives EOF/EIO when child exits.
	_ = slave.Close()

	return &ptyProcess{
		master:    master,
		slaveName: slaveName,
		cmd:       cmd,
		pid:       cmd.Process.Pid,
	}, nil
}

func (p *ptyProcess) CloseMaster() error {
	var closeErr error
	p.closeOnce.Do(func() {
		p.masterClosed.Store(true)
		if p.master != nil {
			closeErr = p.master.Close()
		}
	})
	return closeErr
}

func (p *ptyProcess) Resize(cols, rows int) error {
	if p.master == nil || p.masterClosed.Load() {
		return errors.New("pty master closed")
	}
	return setPTYWinsize(p.master, cols, rows)
}

func (p *ptyProcess) Signal(sig syscall.Signal) error {
	if p.pid <= 0 {
		return errors.New("invalid pid")
	}
	// For interactive terminal signals, prefer the PTY foreground process group if available.
	if p.master != nil && !p.masterClosed.Load() && (sig == syscall.SIGINT || sig == syscall.SIGQUIT || sig == syscall.SIGTSTP) {
		if fg, err := getPTYForegroundPGRP(p.master); err == nil && fg > 0 {
			if err := syscall.Kill(-fg, sig); err == nil {
				return nil
			}
		}
	}
	// Next send to the session process group (-pid), falling back to direct pid.
	if err := syscall.Kill(-p.pid, sig); err != nil {
		if errors.Is(err, syscall.ESRCH) {
			return syscall.Kill(p.pid, sig)
		}
		return err
	}
	return nil
}

func (p *ptyProcess) Wait() (exitCode int, waitErr error) {
	err := p.cmd.Wait()
	if err == nil {
		return 0, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok {
			if ws.Signaled() {
				return 128 + int(ws.Signal()), nil
			}
			return ws.ExitStatus(), nil
		}
		return exitErr.ExitCode(), nil
	}
	return -1, err
}

func mergeEnv(base []string, overrides map[string]string) []string {
	m := make(map[string]string, len(base)+len(overrides)+3)
	order := make([]string, 0, len(base)+len(overrides)+3)
	add := func(k, v string) {
		if _, exists := m[k]; !exists {
			order = append(order, k)
		}
		m[k] = v
	}
	for _, kv := range base {
		if eq := strings.IndexByte(kv, '='); eq > 0 {
			add(kv[:eq], kv[eq+1:])
		}
	}
	if _, ok := m["TERM"]; !ok {
		add("TERM", "xterm-256color")
	}
	if _, ok := m["COLORTERM"]; !ok {
		add("COLORTERM", "truecolor")
	}
	if _, ok := m["LANG"]; !ok {
		add("LANG", "en_US.UTF-8")
	}
	for k, v := range overrides {
		if k != "" {
			add(k, v)
		}
	}
	out := make([]string, 0, len(order))
	for _, k := range order {
		out = append(out, k+"="+m[k])
	}
	return out
}

func parseSignalName(name string) (syscall.Signal, error) {
	upper := strings.ToUpper(strings.TrimSpace(name))
	upper = strings.TrimPrefix(upper, "SIG")
	switch upper {
	case "INT", "2":
		return syscall.SIGINT, nil
	case "TERM", "15":
		return syscall.SIGTERM, nil
	case "KILL", "9":
		return syscall.SIGKILL, nil
	case "HUP", "1":
		return syscall.SIGHUP, nil
	case "QUIT", "3":
		return syscall.SIGQUIT, nil
	case "STOP", "17":
		return syscall.SIGSTOP, nil
	case "TSTP", "18":
		return syscall.SIGTSTP, nil
	case "CONT", "19":
		return syscall.SIGCONT, nil
	case "USR1", "30":
		return syscall.SIGUSR1, nil
	case "USR2", "31":
		return syscall.SIGUSR2, nil
	case "WINCH", "28":
		return syscall.SIGWINCH, nil
	default:
		return 0, fmt.Errorf("unsupported signal: %q", name)
	}
}
