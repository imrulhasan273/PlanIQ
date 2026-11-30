package livedb

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"
)

// SSHTunnelConfig holds SSH bastion / jump-host parameters for port forwarding.
type SSHTunnelConfig struct {
	Enabled        bool   `json:"enabled"`
	Host           string `json:"host"`
	Port           int    `json:"port"`
	Username       string `json:"username"`
	AuthType       string `json:"authType"` // "key" | "password" | "agent"
	PrivateKeyPath string `json:"privateKeyPath,omitempty"`
	Passphrase     string `json:"passphrase,omitempty"`
	Password       string `json:"password,omitempty"`
	StrictHostKey  bool   `json:"strictHostKey,omitempty"`
	AllowConsole   bool   `json:"allowConsole,omitempty"`
}

// SSHTunnel manages a local TCP listener forwarded over an active SSH client connection.
type SSHTunnel struct {
	LocalPort  int
	TargetAddr string
	SSHLabel   string

	listener net.Listener
	client   *ssh.Client
	agentCon net.Conn
	stopCh   chan struct{}
	once     sync.Once
}

func expandHomePath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, "~\\") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			return filepath.Join(home, p[1:])
		}
	}
	return p
}

func buildSSHClientConfig(cfg SSHTunnelConfig) (*ssh.ClientConfig, net.Conn, error) {
	if strings.TrimSpace(cfg.Host) == "" {
		return nil, nil, fmt.Errorf("SSH host is required")
	}
	if strings.TrimSpace(cfg.Username) == "" {
		return nil, nil, fmt.Errorf("SSH username is required")
	}

	var authMethods []ssh.AuthMethod
	var agentConn net.Conn

	method := strings.ToLower(strings.TrimSpace(cfg.AuthType))
	if method == "" {
		if cfg.Password != "" {
			method = "password"
		} else if strings.TrimSpace(cfg.PrivateKeyPath) != "" {
			method = "key"
		} else {
			method = "agent"
		}
	}

	switch method {
	case "key", "private_key":
		keyPath := expandHomePath(cfg.PrivateKeyPath)
		if keyPath == "" {
			return nil, nil, fmt.Errorf("private key file path is required")
		}
		keyBytes, err := os.ReadFile(keyPath)
		if err != nil {
			return nil, nil, fmt.Errorf("read SSH private key %q: %w", keyPath, err)
		}
		var signer ssh.Signer
		if cfg.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase(keyBytes, []byte(cfg.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey(keyBytes)
		}
		if err != nil {
			return nil, nil, fmt.Errorf("parse SSH private key: %w", err)
		}
		authMethods = append(authMethods, ssh.PublicKeys(signer))

	case "password":
		if cfg.Password == "" {
			return nil, nil, fmt.Errorf("SSH password is required")
		}
		authMethods = append(
			authMethods,
			ssh.Password(cfg.Password),
			ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range questions {
					answers[i] = cfg.Password
				}
				return answers, nil
			}),
		)

	case "agent", "ssh_agent":
		sock := os.Getenv("SSH_AUTH_SOCK")
		if sock == "" {
			return nil, nil, fmt.Errorf("SSH_AUTH_SOCK is not set; start ssh-agent or use Private Key / Password")
		}
		conn, err := net.Dial("unix", sock)
		if err != nil {
			return nil, nil, fmt.Errorf("connect to ssh-agent: %w", err)
		}
		agentConn = conn
		authMethods = append(authMethods, ssh.PublicKeysCallback(agent.NewClient(conn).Signers))

	default:
		return nil, nil, fmt.Errorf("unsupported SSH auth method %q", cfg.AuthType)
	}

	var hostKeyCb ssh.HostKeyCallback
	if cfg.StrictHostKey {
		home, _ := os.UserHomeDir()
		khPath := filepath.Join(home, ".ssh", "known_hosts")
		cb, err := knownhosts.New(khPath)
		if err != nil {
			if agentConn != nil {
				_ = agentConn.Close()
			}
			return nil, nil, fmt.Errorf("load %s for strict host key verification: %w", khPath, err)
		}
		hostKeyCb = cb
	} else {
		hostKeyCb = ssh.InsecureIgnoreHostKey()
	}

	return &ssh.ClientConfig{
		User:            strings.TrimSpace(cfg.Username),
		Auth:            authMethods,
		HostKeyCallback: hostKeyCb,
		Timeout:         10 * time.Second,
	}, agentConn, nil
}

// StartSSHTunnel dials the SSH server and starts forwarding 127.0.0.1:<ephemeral> -> remoteHost:remotePort.
func StartSSHTunnel(ctx context.Context, cfg SSHTunnelConfig, remoteHost string, remotePort int) (*SSHTunnel, error) {
	sshPort := cfg.Port
	if sshPort <= 0 {
		sshPort = 22
	}
	if strings.TrimSpace(remoteHost) == "" {
		remoteHost = "127.0.0.1"
	}
	if remotePort <= 0 {
		remotePort = 5432
	}

	sshCfg, agentConn, err := buildSSHClientConfig(cfg)
	if err != nil {
		return nil, err
	}

	sshAddr := fmt.Sprintf("%s:%d", strings.TrimSpace(cfg.Host), sshPort)
	dialer := net.Dialer{Timeout: 10 * time.Second}
	rawConn, err := dialer.DialContext(ctx, "tcp", sshAddr)
	if err != nil {
		if agentConn != nil {
			_ = agentConn.Close()
		}
		return nil, fmt.Errorf("SSH dial %s failed: %w", sshAddr, err)
	}

	c, chans, reqs, err := ssh.NewClientConn(rawConn, sshAddr, sshCfg)
	if err != nil {
		_ = rawConn.Close()
		if agentConn != nil {
			_ = agentConn.Close()
		}
		return nil, fmt.Errorf("SSH handshake with %s failed: %w", sshAddr, err)
	}
	client := ssh.NewClient(c, chans, reqs)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = client.Close()
		if agentConn != nil {
			_ = agentConn.Close()
		}
		return nil, fmt.Errorf("failed to bind local tunnel port: %w", err)
	}

	localAddr := ln.Addr().(*net.TCPAddr)
	targetAddr := fmt.Sprintf("%s:%d", strings.TrimSpace(remoteHost), remotePort)

	t := &SSHTunnel{
		LocalPort:  localAddr.Port,
		TargetAddr: targetAddr,
		SSHLabel:   fmt.Sprintf("%s@%s:%d", strings.TrimSpace(cfg.Username), strings.TrimSpace(cfg.Host), sshPort),
		listener:   ln,
		client:     client,
		agentCon:   agentConn,
		stopCh:     make(chan struct{}),
	}

	// Keepalive loop to prevent NAT / Contabo firewall idle drops
	go func() {
		ticker := time.NewTicker(20 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-t.stopCh:
				return
			case <-ticker.C:
				_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
				if err != nil {
					return
				}
			}
		}
	}()

	// Accept loop
	go func() {
		for {
			localConn, err := ln.Accept()
			if err != nil {
				return
			}
			go t.forwardConn(localConn)
		}
	}()

	return t, nil
}

func (t *SSHTunnel) forwardConn(localConn net.Conn) {
	remoteConn, err := t.client.Dial("tcp", t.TargetAddr)
	if err != nil {
		_ = localConn.Close()
		return
	}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(remoteConn, localConn)
		_ = remoteConn.Close()
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(localConn, remoteConn)
		_ = localConn.Close()
	}()
	wg.Wait()
}

// Close shuts down the local listener and underlying SSH connection.
func (t *SSHTunnel) Close() {
	if t == nil {
		return
	}
	t.once.Do(func() {
		close(t.stopCh)
		if t.listener != nil {
			_ = t.listener.Close()
		}
		if t.client != nil {
			_ = t.client.Close()
		}
		if t.agentCon != nil {
			_ = t.agentCon.Close()
		}
	})
}

// TestSSHTunnelConnection verifies the SSH handshake and checks that remoteHost:remotePort is reachable from the bastion.
func TestSSHTunnelConnection(ctx context.Context, cfg SSHTunnelConfig, remoteHost string, remotePort int) (string, error) {
	tun, err := StartSSHTunnel(ctx, cfg, remoteHost, remotePort)
	if err != nil {
		return "", err
	}
	defer tun.Close()

	// Verify remote target port is reachable through the tunnel
	rc, err := tun.client.Dial("tcp", tun.TargetAddr)
	if err != nil {
		return "", fmt.Errorf("SSH connected to %s, but target %s is unreachable: %w", tun.SSHLabel, tun.TargetAddr, err)
	}
	_ = rc.Close()
	return fmt.Sprintf("SSH tunnel OK (%s → %s)", tun.SSHLabel, tun.TargetAddr), nil
}

// SSHConfigAlias represents an entry parsed from ~/.ssh/config for quick import.
type SSHConfigAlias struct {
	Alias        string `json:"alias"`
	HostName     string `json:"hostName"`
	Port         int    `json:"port"`
	User         string `json:"user"`
	IdentityFile string `json:"identityFile,omitempty"`
}

// ListSSHConfigAliases parses non-wildcard Host blocks from ~/.ssh/config.
func ListSSHConfigAliases() ([]SSHConfigAlias, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(filepath.Join(home, ".ssh", "config"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	var aliases []SSHConfigAlias
	var cur *SSHConfigAlias
	flush := func() {
		if cur != nil && cur.Alias != "" && cur.HostName != "" {
			if cur.Port <= 0 {
				cur.Port = 22
			}
			aliases = append(aliases, *cur)
		}
		cur = nil
	}

	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		key := strings.ToLower(fields[0])
		val := strings.Join(fields[1:], " ")
		switch key {
		case "host":
			flush()
			firstAlias := fields[1]
			if !strings.ContainsAny(firstAlias, "*?") {
				cur = &SSHConfigAlias{Alias: firstAlias, Port: 22}
			}
		case "hostname":
			if cur != nil {
				cur.HostName = val
			}
		case "port":
			if cur != nil {
				var p int
				_, _ = fmt.Sscanf(val, "%d", &p)
				if p > 0 {
					cur.Port = p
				}
			}
		case "user":
			if cur != nil {
				cur.User = val
			}
		case "identityfile":
			if cur != nil && cur.IdentityFile == "" {
				cur.IdentityFile = strings.Trim(val, `"'`)
			}
		}
	}
	flush()
	return aliases, nil
}
