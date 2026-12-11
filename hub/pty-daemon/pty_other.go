//go:build !darwin

package main

import (
	"errors"
	"os"
	"syscall"
)

var errUnsupportedPlatform = errors.New("pty-daemon native PTY is only implemented for darwin")

type ptyProcess struct {
	master    *os.File
	slaveName string
	pid       int
}

func startPTYProcess(command string, args []string, cwd string, env map[string]string, cols, rows int) (*ptyProcess, error) {
	return nil, errUnsupportedPlatform
}

func (p *ptyProcess) CloseMaster() error {
	if p.master != nil {
		return p.master.Close()
	}
	return nil
}

func (p *ptyProcess) Resize(cols, rows int) error {
	return errUnsupportedPlatform
}

func (p *ptyProcess) Signal(sig syscall.Signal) error {
	return errUnsupportedPlatform
}

func (p *ptyProcess) Wait() (int, error) {
	return -1, errUnsupportedPlatform
}

func parseSignalName(name string) (syscall.Signal, error) {
	return 0, errUnsupportedPlatform
}
