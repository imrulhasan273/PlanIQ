package livedb

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path"
	"strings"
	"sync"

	"golang.org/x/crypto/ssh"
)

// SSHConsoleSession manages an interactive PTY shell over the active SSH tunnel's *ssh.Client.
type SSHConsoleSession struct {
	mu      sync.Mutex
	session *ssh.Session
	stdin   io.WriteCloser
	closed  bool
}

func shellQuoteSSH(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'"
}

func startSSHConsoleSession(sshClient *ssh.Client, cols, rows int, onOutput func(string), onClose func()) (*SSHConsoleSession, error) {
	if sshClient == nil {
		return nil, fmt.Errorf("no active SSH tunnel client")
	}
	if cols <= 0 {
		cols = 100
	}
	if rows <= 0 {
		rows = 28
	}

	sess, err := sshClient.NewSession()
	if err != nil {
		return nil, fmt.Errorf("open SSH session: %w", err)
	}

	modes := ssh.TerminalModes{
		ssh.ECHO:          1,
		ssh.TTY_OP_ISPEED: 14400,
		ssh.TTY_OP_OSPEED: 14400,
	}
	if err := sess.RequestPty("xterm-256color", rows, cols, modes); err != nil {
		_ = sess.Close()
		return nil, fmt.Errorf("request PTY: %w", err)
	}

	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return nil, fmt.Errorf("open stdin pipe: %w", err)
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = sess.Close()
		return nil, fmt.Errorf("open stdout pipe: %w", err)
	}
	stderr, err := sess.StderrPipe()
	if err != nil {
		_ = sess.Close()
		return nil, fmt.Errorf("open stderr pipe: %w", err)
	}

	if err := sess.Shell(); err != nil {
		_ = sess.Close()
		return nil, fmt.Errorf("start remote shell: %w", err)
	}

	cs := &SSHConsoleSession{
		session: sess,
		stdin:   stdin,
	}

	streamPipe := func(r io.Reader) {
		buf := make([]byte, 4096)
		for {
			n, readErr := r.Read(buf)
			if n > 0 && onOutput != nil {
				onOutput(string(buf[:n]))
			}
			if readErr != nil {
				return
			}
		}
	}

	go streamPipe(stdout)
	go streamPipe(stderr)
	go func() {
		_ = sess.Wait()
		cs.Close()
		if onClose != nil {
			onClose()
		}
	}()

	return cs, nil
}

func (s *SSHConsoleSession) Write(data string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.stdin == nil {
		return fmt.Errorf("SSH console session is closed")
	}
	_, err := io.WriteString(s.stdin, data)
	return err
}

func (s *SSHConsoleSession) Resize(cols, rows int) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.session == nil {
		return nil
	}
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return s.session.WindowChange(rows, cols)
}

func (s *SSHConsoleSession) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	if s.stdin != nil {
		_ = s.stdin.Close()
	}
	if s.session != nil {
		_ = s.session.Close()
	}
}

func (c *Client) closeAllConsolesLocked() {
	for id, cs := range c.consoles {
		if cs != nil {
			cs.Close()
		}
		delete(c.consoles, id)
	}
}

// StartSSHConsoleTab opens a named interactive PTY shell tab over the active SSH tunnel.
func (c *Client) StartSSHConsoleTab(tabID string, cols, rows int, onOutput func(string), onClose func()) error {
	if strings.TrimSpace(tabID) == "" {
		tabID = "default"
	}
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.activeTunnel == nil || c.activeTunnel.client == nil || !c.status.Connected {
		return fmt.Errorf("connect via an SSH-tunneled profile first")
	}
	if !c.status.AllowSshConsole {
		return fmt.Errorf("DBA SSH Console is disabled for this connection profile (enable it in Connections -> SSH Tunnel)")
	}
	if c.consoles == nil {
		c.consoles = make(map[string]*SSHConsoleSession)
	}
	if prev, ok := c.consoles[tabID]; ok && prev != nil {
		prev.Close()
		delete(c.consoles, tabID)
	}

	cs, err := startSSHConsoleSession(c.activeTunnel.client, cols, rows, onOutput, onClose)
	if err != nil {
		return err
	}
	c.consoles[tabID] = cs
	return nil
}

// WriteSSHConsoleTab sends keystrokes or commands to a specific SSH PTY tab session.
func (c *Client) WriteSSHConsoleTab(tabID, data string) error {
	if strings.TrimSpace(tabID) == "" {
		tabID = "default"
	}
	c.mu.RLock()
	cs := c.consoles[tabID]
	c.mu.RUnlock()
	if cs == nil {
		return fmt.Errorf("SSH console tab %q is not active", tabID)
	}
	return cs.Write(data)
}

// ResizeSSHConsoleTab updates the remote PTY window size for a specific tab.
func (c *Client) ResizeSSHConsoleTab(tabID string, cols, rows int) error {
	if strings.TrimSpace(tabID) == "" {
		tabID = "default"
	}
	c.mu.RLock()
	cs := c.consoles[tabID]
	c.mu.RUnlock()
	if cs == nil {
		return nil
	}
	return cs.Resize(cols, rows)
}

// CloseSSHConsoleTab closes a single SSH PTY tab without closing the DB tunnel or other tabs.
func (c *Client) CloseSSHConsoleTab(tabID string) error {
	if strings.TrimSpace(tabID) == "" {
		tabID = "default"
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if cs, ok := c.consoles[tabID]; ok && cs != nil {
		cs.Close()
		delete(c.consoles, tabID)
	}
	return nil
}

// Backwards-compatible single-tab wrappers (use "default" tab).
func (c *Client) StartSSHConsole(cols, rows int, onOutput func(string), onClose func()) error {
	return c.StartSSHConsoleTab("default", cols, rows, onOutput, onClose)
}

func (c *Client) WriteSSHConsole(data string) error {
	return c.WriteSSHConsoleTab("default", data)
}

func (c *Client) ResizeSSHConsole(cols, rows int) error {
	return c.ResizeSSHConsoleTab("default", cols, rows)
}

func (c *Client) CloseSSHConsole() error {
	return c.CloseSSHConsoleTab("default")
}

func (c *Client) activeSSHClient() (*ssh.Client, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.activeTunnel == nil || c.activeTunnel.client == nil || !c.status.Connected {
		return nil, fmt.Errorf("connect via an SSH-tunneled profile first")
	}
	if !c.status.AllowSshConsole {
		return nil, fmt.Errorf("DBA SSH Console is disabled for this connection profile")
	}
	return c.activeTunnel.client, nil
}

// UploadBytesToSSH streams raw bytes to remotePath on the VPS over the active SSH tunnel.
func (c *Client) UploadBytesToSSH(remotePath string, data []byte) (int64, error) {
	sshClient, err := c.activeSSHClient()
	if err != nil {
		return 0, err
	}
	remotePath = strings.TrimSpace(remotePath)
	if remotePath == "" {
		return 0, fmt.Errorf("remote destination path is required")
	}
	dir := path.Dir(remotePath)
	sess, err := sshClient.NewSession()
	if err != nil {
		return 0, fmt.Errorf("open SSH upload session: %w", err)
	}
	defer sess.Close()

	var stderr bytes.Buffer
	sess.Stderr = &stderr
	stdin, err := sess.StdinPipe()
	if err != nil {
		return 0, fmt.Errorf("open SSH stdin pipe: %w", err)
	}
	cmd := fmt.Sprintf("mkdir -p %s && cat > %s", shellQuoteSSH(dir), shellQuoteSSH(remotePath))
	if err := sess.Start(cmd); err != nil {
		return 0, fmt.Errorf("start remote upload: %w", err)
	}
	n, wErr := io.Copy(stdin, bytes.NewReader(data))
	_ = stdin.Close()
	if waitErr := sess.Wait(); waitErr != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = waitErr.Error()
		}
		return 0, fmt.Errorf("remote upload failed: %s", msg)
	}
	if wErr != nil {
		return 0, wErr
	}
	return n, nil
}

// UploadLocalFileToSSH streams a local file directly to remotePath on the VPS over SSH.
func (c *Client) UploadLocalFileToSSH(localPath, remotePath string) (int64, error) {
	sshClient, err := c.activeSSHClient()
	if err != nil {
		return 0, err
	}
	f, err := os.Open(localPath)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	dir := path.Dir(remotePath)
	sess, err := sshClient.NewSession()
	if err != nil {
		return 0, fmt.Errorf("open SSH upload session: %w", err)
	}
	defer sess.Close()

	var stderr bytes.Buffer
	sess.Stderr = &stderr
	stdin, err := sess.StdinPipe()
	if err != nil {
		return 0, fmt.Errorf("open SSH stdin pipe: %w", err)
	}
	cmd := fmt.Sprintf("mkdir -p %s && cat > %s", shellQuoteSSH(dir), shellQuoteSSH(remotePath))
	if err := sess.Start(cmd); err != nil {
		return 0, fmt.Errorf("start remote upload: %w", err)
	}
	n, cErr := io.Copy(stdin, f)
	_ = stdin.Close()
	if waitErr := sess.Wait(); waitErr != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = waitErr.Error()
		}
		return 0, fmt.Errorf("remote upload failed: %s", msg)
	}
	if cErr != nil {
		return 0, cErr
	}
	return n, nil
}

// DownloadRemoteFileFromSSH streams a remote file on the VPS to localPath over SSH.
func (c *Client) DownloadRemoteFileFromSSH(remotePath, localPath string) (int64, error) {
	sshClient, err := c.activeSSHClient()
	if err != nil {
		return 0, err
	}
	remotePath = strings.TrimSpace(remotePath)
	if remotePath == "" {
		return 0, fmt.Errorf("remote file path is required")
	}

	sess, err := sshClient.NewSession()
	if err != nil {
		return 0, fmt.Errorf("open SSH download session: %w", err)
	}
	defer sess.Close()

	stdout, err := sess.StdoutPipe()
	if err != nil {
		return 0, fmt.Errorf("open SSH stdout pipe: %w", err)
	}
	var stderr bytes.Buffer
	sess.Stderr = &stderr

	cmd := fmt.Sprintf("cat %s", shellQuoteSSH(remotePath))
	if err := sess.Start(cmd); err != nil {
		return 0, fmt.Errorf("start remote download: %w", err)
	}

	outFile, err := os.Create(localPath)
	if err != nil {
		return 0, err
	}
	n, cErr := io.Copy(outFile, stdout)
	_ = outFile.Close()

	if waitErr := sess.Wait(); waitErr != nil {
		_ = os.Remove(localPath)
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = waitErr.Error()
		}
		return 0, fmt.Errorf("remote download failed: %s", msg)
	}
	if cErr != nil {
		_ = os.Remove(localPath)
		return 0, cErr
	}
	return n, nil
}

// RemoteFileEntry represents a file or directory on the remote VPS over SSH.
type RemoteFileEntry struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	IsDir     bool   `json:"isDir"`
	SizeBytes int64  `json:"sizeBytes"`
}

// RemoteDirListing contains the resolved remote directory path and its sorted entries.
type RemoteDirListing struct {
	CurrentDir string            `json:"currentDir"`
	ParentDir  string            `json:"parentDir"`
	Entries    []RemoteFileEntry `json:"entries"`
}

// ListRemoteSSHDir lists files and subdirectories at dir (defaulting to $HOME) on the active SSH VPS.
func (c *Client) ListRemoteSSHDir(dir string) (*RemoteDirListing, error) {
	sshClient, err := c.activeSSHClient()
	if err != nil {
		return nil, err
	}
	target := strings.TrimSpace(dir)
	if target == "" || target == "~" {
		target = "$HOME"
	} else if strings.HasPrefix(target, "~/") {
		target = "$HOME/" + shellQuoteSSH(target[2:])
	} else {
		target = shellQuoteSSH(target)
	}

	sess, err := sshClient.NewSession()
	if err != nil {
		return nil, fmt.Errorf("open SSH session: %w", err)
	}
	defer sess.Close()

	// Portable shell snippet that resolves pwd and lists dirs/files with size in bytes
	script := fmt.Sprintf(
		`cd %s 2>/dev/null || exit 1; pwd; for f in .* *; do [ "$f" = "." ] || [ "$f" = ".." ] || [ ! -e "$f" ] && continue; if [ -d "$f" ]; then printf 'D\t0\t%%s\n' "$f"; else sz=$(wc -c < "$f" 2>/dev/null | tr -d ' '); printf 'F\t%%s\t%%s\n' "${sz:-0}" "$f"; fi; done`,
		target,
	)
	out, err := sess.CombinedOutput(script)
	if err != nil {
		return nil, fmt.Errorf("cannot open remote directory %q: %s", dir, strings.TrimSpace(string(out)))
	}

	lines := strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) == "" {
		return nil, fmt.Errorf("unexpected empty response from remote directory listing")
	}
	curDir := strings.TrimSpace(lines[0])
	parent := path.Dir(curDir)

	var dirs []RemoteFileEntry
	var files []RemoteFileEntry
	for _, line := range lines[1:] {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 3)
		if len(parts) != 3 {
			continue
		}
		kind, szStr, name := parts[0], parts[1], parts[2]
		var sz int64
		_, _ = fmt.Sscanf(szStr, "%d", &sz)
		entry := RemoteFileEntry{
			Name:      name,
			Path:      path.Join(curDir, name),
			IsDir:     kind == "D",
			SizeBytes: sz,
		}
		if entry.IsDir {
			dirs = append(dirs, entry)
		} else {
			files = append(files, entry)
		}
	}
	entries := make([]RemoteFileEntry, 0, len(dirs)+len(files))
	entries = append(entries, dirs...)
	entries = append(entries, files...)
	return &RemoteDirListing{
		CurrentDir: curDir,
		ParentDir:  parent,
		Entries:    entries,
	}, nil
}

// CreateRemoteSSHDir creates a directory (mkdir -p) on the active SSH VPS.
func (c *Client) CreateRemoteSSHDir(dir string) error {
	sshClient, err := c.activeSSHClient()
	if err != nil {
		return err
	}
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return fmt.Errorf("directory path is required")
	}
	sess, err := sshClient.NewSession()
	if err != nil {
		return fmt.Errorf("open SSH session: %w", err)
	}
	defer sess.Close()
	if out, err := sess.CombinedOutput(fmt.Sprintf("mkdir -p %s", shellQuoteSSH(dir))); err != nil {
		return fmt.Errorf("mkdir failed: %s", strings.TrimSpace(string(out)))
	}
	return nil
}

// ─── Read-only Linux Users & Permissions Tree Inspection ──────────────────────

type LinuxUserInfo struct {
	Username       string   `json:"username"`
	UID            int      `json:"uid"`
	GID            int      `json:"gid"`
	FullName       string   `json:"fullName"`
	HomeDir        string   `json:"homeDir"`
	Shell          string   `json:"shell"`
	Groups         []string `json:"groups"`
	HasSudo        bool     `json:"hasSudo"`
	IsRoot         bool     `json:"isRoot"`
	LockStatus     string   `json:"lockStatus"`
	SshKeyCount    int      `json:"sshKeyCount"`
	SshKeyPreviews []string `json:"sshKeyPreviews"`
	AllowedInSSH   string   `json:"allowedInSsh"`
}

type LinuxGroupInfo struct {
	Name    string   `json:"name"`
	GID     int      `json:"gid"`
	Members []string `json:"members"`
}

type LinuxSudoRule struct {
	File    string `json:"file"`
	Content string `json:"content"`
}

type LinuxUsersOverview struct {
	Hostname        string           `json:"hostname"`
	CurrentUser     string           `json:"currentUser"`
	PermitRootLogin string           `json:"permitRootLogin"`
	PasswordAuth    string           `json:"passwordAuth"`
	AllowUsers      []string         `json:"allowUsers"`
	Users           []LinuxUserInfo  `json:"users"`
	Groups          []LinuxGroupInfo `json:"groups"`
	SudoRules       []LinuxSudoRule  `json:"sudoRules"`
	UfwStatus       string           `json:"ufwStatus"`
	PgHbaPath       string           `json:"pgHbaPath"`
	PgHbaRules      []string         `json:"pgHbaRules"`
	ActiveSessions  string           `json:"activeSessions"`
	RecentLogins    string           `json:"recentLogins"`
	AuthLogEvents   string           `json:"authLogEvents"`
	ListeningPorts  string           `json:"listeningPorts"`
	PgServiceStatus string           `json:"pgServiceStatus"`
	Fail2BanStatus  string           `json:"fail2banStatus"`
	DiskUsage       string           `json:"diskUsage"`
	InodeUsage      string           `json:"inodeUsage"`
	PgConfSummary   string           `json:"pgConfSummary"`
	Notes           []string         `json:"notes"`
}

// InspectRemoteLinuxUsers runs a read-only inspection script over the active SSH tunnel
// to preview Linux human users, group memberships, SSH keys, sudoers.d rules, and sshd policy.
func (c *Client) InspectRemoteLinuxUsers() (*LinuxUsersOverview, error) {
	sshClient, err := c.activeSSHClient()
	if err != nil {
		return nil, err
	}
	sess, err := sshClient.NewSession()
	if err != nil {
		return nil, fmt.Errorf("open SSH session: %w", err)
	}
	defer sess.Close()

	script := `
echo "===HOST==="
hostname 2>/dev/null || echo "unknown"
whoami 2>/dev/null || echo "unknown"
echo "===PASSWD==="
getent passwd 2>/dev/null || cat /etc/passwd 2>/dev/null
echo "===GROUPS==="
getent group 2>/dev/null || cat /etc/group 2>/dev/null
echo "===SSHD==="
grep -hiE '^[[:space:]]*(PermitRootLogin|PasswordAuthentication|AllowUsers)[[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d/*.conf 2>/dev/null || true
echo "===LOCK==="
awk -F: '($3 == 0 || ($3 >= 1000 && $3 < 65534)) {print $1}' /etc/passwd 2>/dev/null | while read -r u; do
  st=$(passwd -S "$u" 2>/dev/null || sudo -n passwd -S "$u" 2>/dev/null || true)
  if [ -n "$st" ]; then echo "$st"; fi
done
echo "===KEYS==="
awk -F: '($3 == 0 || ($3 >= 1000 && $3 < 65534)) {print $1 ":" $6}' /etc/passwd 2>/dev/null | while IFS=: read -r u h; do
  ak="$h/.ssh/authorized_keys"
  lines=$(cat "$ak" 2>/dev/null || sudo -n cat "$ak" 2>/dev/null || true)
  if [ -n "$lines" ]; then
    printf "%s\n" "$lines" | grep -vE '^[[:space:]]*(#|$)' | while read -r k; do
      echo "$u|$k"
    done
  fi
done
echo "===SUDOERS==="
for f in /etc/sudoers.d/*; do
  [ -e "$f" ] || continue
  base=$(basename "$f")
  [ "$base" = "README" ] && continue
  content=$(cat "$f" 2>/dev/null || sudo -n cat "$f" 2>/dev/null || true)
  if [ -n "$content" ]; then
    echo "---FILE:$base---"
    printf "%s\n" "$content"
  fi
done
echo "===UFW==="
(ufw status verbose 2>/dev/null || sudo -n ufw status verbose 2>/dev/null || true)
echo "===PGHBA==="
for p in /etc/postgresql/*/main/pg_hba.conf; do
  [ -e "$p" ] || continue
  echo "---PATH:$p---"
  (cat "$p" 2>/dev/null || sudo -n cat "$p" 2>/dev/null || true) | grep -vE '^[[:space:]]*(#|$)' || true
  break
done
echo "===WHO==="
(who -u 2>/dev/null || w 2>/dev/null || true)
echo "===LAST==="
(last -n 20 -F 2>/dev/null || last -n 20 2>/dev/null || true)
echo "===AUTHLOG==="
(grep -iE 'Failed password|Invalid user|Accepted publickey|Accepted password|session opened' /var/log/auth.log 2>/dev/null || sudo -n grep -iE 'Failed password|Invalid user|Accepted publickey|Accepted password|session opened' /var/log/auth.log 2>/dev/null || true) | tail -n 35
echo "===PORTS==="
(ss -tulpn 2>/dev/null || sudo -n ss -tulpn 2>/dev/null || netstat -tulpn 2>/dev/null || true)
echo "===PGSERVICE==="
(systemctl status postgresql --no-pager -n 12 2>/dev/null || true)
echo "===FAIL2BAN==="
(fail2ban-client status 2>/dev/null || sudo -n fail2ban-client status 2>/dev/null || true)
echo "===DISK==="
(df -h 2>/dev/null || true)
echo "===INODES==="
(df -ih 2>/dev/null || true)
echo "===PGCONF==="
for p in /etc/postgresql/*/main/postgresql.conf; do
  [ -e "$p" ] || continue
  echo "# $p"
  (cat "$p" 2>/dev/null || sudo -n cat "$p" 2>/dev/null || true) | grep -E '^[[:space:]]*(listen_addresses|port|max_connections|shared_buffers|effective_cache_size|work_mem|maintenance_work_mem|wal_level|archive_mode|max_wal_size|log_min_duration_statement|password_encryption|ssl)[[:space:]]*=' || true
  break
done
`
	outBytes, err := sess.CombinedOutput("sh -c " + shellQuoteSSH(script))
	if err != nil && len(outBytes) == 0 {
		return nil, fmt.Errorf("inspect remote users: %w", err)
	}
	return parseLinuxUsersOverview(string(outBytes)), nil
}

func parseLinuxUsersOverview(raw string) *LinuxUsersOverview {
	res := &LinuxUsersOverview{
		Users:      []LinuxUserInfo{},
		Groups:     []LinuxGroupInfo{},
		SudoRules:  []LinuxSudoRule{},
		AllowUsers: []string{},
		PgHbaRules: []string{},
		Notes:      []string{},
	}
	var ufwLines []string
	var whoLines, lastLines, authLines, portLines, pgSvcLines, f2bLines, diskLines, inodeLines, pgConfLines []string

	section := ""
	var currentSudoFile string
	var currentSudoLines []string

	type rawUser struct {
		info LinuxUserInfo
	}
	userMap := map[string]*rawUser{}
	userOrder := []string{}
	gidToGroup := map[int]string{}
	userGroups := map[string]map[string]bool{}
	addGroupToUser := func(u, g string) {
		if u == "" || g == "" {
			return
		}
		if userGroups[u] == nil {
			userGroups[u] = map[string]bool{}
		}
		userGroups[u][g] = true
	}

	flushSudo := func() {
		if currentSudoFile != "" {
			res.SudoRules = append(res.SudoRules, LinuxSudoRule{
				File:    currentSudoFile,
				Content: strings.TrimSpace(strings.Join(currentSudoLines, "\n")),
			})
			currentSudoFile = ""
			currentSudoLines = nil
		}
	}

	hostLineIdx := 0
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		switch trimmed {
		case "===HOST===", "===PASSWD===", "===GROUPS===", "===SSHD===", "===LOCK===", "===KEYS===", "===SUDOERS===", "===UFW===", "===PGHBA===", "===WHO===", "===LAST===", "===AUTHLOG===", "===PORTS===", "===PGSERVICE===", "===FAIL2BAN===", "===DISK===", "===INODES===", "===PGCONF===":
			flushSudo()
			section = trimmed
			continue
		}

		switch section {
		case "===HOST===":
			if trimmed == "" {
				continue
			}
			if hostLineIdx == 0 {
				res.Hostname = trimmed
			} else if hostLineIdx == 1 {
				res.CurrentUser = trimmed
			}
			hostLineIdx++
		case "===PASSWD===":
			parts := strings.Split(line, ":")
			if len(parts) < 7 {
				continue
			}
			var uid, gid int
			fmt.Sscanf(parts[2], "%d", &uid)
			fmt.Sscanf(parts[3], "%d", &gid)
			if uid != 0 && (uid < 1000 || uid >= 65534) {
				continue
			}
			fullName := strings.Split(parts[4], ",")[0]
			u := &rawUser{
				info: LinuxUserInfo{
					Username:       parts[0],
					UID:            uid,
					GID:            gid,
					FullName:       strings.TrimSpace(fullName),
					HomeDir:        parts[5],
					Shell:          parts[6],
					Groups:         []string{},
					IsRoot:         uid == 0,
					SshKeyPreviews: []string{},
				},
			}
			userMap[parts[0]] = u
			userOrder = append(userOrder, parts[0])
		case "===GROUPS===":
			parts := strings.Split(line, ":")
			if len(parts) < 4 {
				continue
			}
			gName := parts[0]
			var gid int
			fmt.Sscanf(parts[2], "%d", &gid)
			gidToGroup[gid] = gName
			var members []string
			if strings.TrimSpace(parts[3]) != "" {
				for _, m := range strings.Split(parts[3], ",") {
					m = strings.TrimSpace(m)
					if m != "" {
						members = append(members, m)
						addGroupToUser(m, gName)
					}
				}
			}
			if gid == 0 || gid >= 1000 || gName == "sudo" || gName == "wheel" || gName == "admin" || gName == "postgres" || len(members) > 0 {
				if members == nil {
					members = []string{}
				}
				res.Groups = append(res.Groups, LinuxGroupInfo{
					Name:    gName,
					GID:     gid,
					Members: members,
				})
			}
		case "===SSHD===":
			fields := strings.Fields(trimmed)
			if len(fields) >= 2 {
				key := strings.ToLower(fields[0])
				switch key {
				case "permitrootlogin":
					res.PermitRootLogin = fields[1]
				case "passwordauthentication":
					res.PasswordAuth = fields[1]
				case "allowusers":
					res.AllowUsers = append(res.AllowUsers, fields[1:]...)
				}
			}
		case "===LOCK===":
			fields := strings.Fields(trimmed)
			if len(fields) >= 2 {
				if u, ok := userMap[fields[0]]; ok {
					u.info.LockStatus = fields[1]
				}
			}
		case "===KEYS===":
			idx := strings.Index(line, "|")
			if idx <= 0 {
				continue
			}
			uname := line[:idx]
			keyLine := strings.TrimSpace(line[idx+1:])
			if u, ok := userMap[uname]; ok && keyLine != "" {
				u.info.SshKeyCount++
				fields := strings.Fields(keyLine)
				preview := keyLine
				if len(fields) >= 2 {
					alg := fields[0]
					body := fields[1]
					if len(body) > 16 {
						body = body[:10] + "…" + body[len(body)-6:]
					}
					comment := ""
					if len(fields) >= 3 {
						comment = " " + strings.Join(fields[2:], " ")
					}
					preview = alg + " " + body + comment
				}
				u.info.SshKeyPreviews = append(u.info.SshKeyPreviews, preview)
			}
		case "===SUDOERS===":
			if strings.HasPrefix(trimmed, "---FILE:") && strings.HasSuffix(trimmed, "---") {
				flushSudo()
				currentSudoFile = strings.TrimSuffix(strings.TrimPrefix(trimmed, "---FILE:"), "---")
			} else if currentSudoFile != "" {
				currentSudoLines = append(currentSudoLines, line)
			}
		case "===UFW===":
			if trimmed != "" {
				ufwLines = append(ufwLines, line)
			}
		case "===PGHBA===":
			if strings.HasPrefix(trimmed, "---PATH:") && strings.HasSuffix(trimmed, "---") {
				res.PgHbaPath = strings.TrimSuffix(strings.TrimPrefix(trimmed, "---PATH:"), "---")
			} else if trimmed != "" {
				res.PgHbaRules = append(res.PgHbaRules, trimmed)
			}
		case "===WHO===":
			if trimmed != "" {
				whoLines = append(whoLines, line)
			}
		case "===LAST===":
			if trimmed != "" {
				lastLines = append(lastLines, line)
			}
		case "===AUTHLOG===":
			if trimmed != "" {
				authLines = append(authLines, line)
			}
		case "===PORTS===":
			if trimmed != "" {
				portLines = append(portLines, line)
			}
		case "===PGSERVICE===":
			if trimmed != "" {
				pgSvcLines = append(pgSvcLines, line)
			}
		case "===FAIL2BAN===":
			if trimmed != "" {
				f2bLines = append(f2bLines, line)
			}
		case "===DISK===":
			if trimmed != "" {
				diskLines = append(diskLines, line)
			}
		case "===INODES===":
			if trimmed != "" {
				inodeLines = append(inodeLines, line)
			}
		case "===PGCONF===":
			if trimmed != "" {
				pgConfLines = append(pgConfLines, line)
			}
		}
	}
	flushSudo()
	res.UfwStatus = strings.TrimSpace(strings.Join(ufwLines, "\n"))
	res.ActiveSessions = strings.TrimSpace(strings.Join(whoLines, "\n"))
	res.RecentLogins = strings.TrimSpace(strings.Join(lastLines, "\n"))
	res.AuthLogEvents = strings.TrimSpace(strings.Join(authLines, "\n"))
	res.ListeningPorts = strings.TrimSpace(strings.Join(portLines, "\n"))
	res.PgServiceStatus = strings.TrimSpace(strings.Join(pgSvcLines, "\n"))
	res.Fail2BanStatus = strings.TrimSpace(strings.Join(f2bLines, "\n"))
	res.DiskUsage = strings.TrimSpace(strings.Join(diskLines, "\n"))
	res.InodeUsage = strings.TrimSpace(strings.Join(inodeLines, "\n"))
	res.PgConfSummary = strings.TrimSpace(strings.Join(pgConfLines, "\n"))

	allowSet := map[string]bool{}
	for _, au := range res.AllowUsers {
		allowSet[au] = true
	}

	for _, uname := range userOrder {
		u := userMap[uname]
		if primary, ok := gidToGroup[u.info.GID]; ok {
			addGroupToUser(uname, primary)
		}
		for g := range userGroups[uname] {
			u.info.Groups = append(u.info.Groups, g)
			if g == "sudo" || g == "wheel" || g == "admin" {
				u.info.HasSudo = true
			}
		}
		if u.info.IsRoot {
			u.info.HasSudo = true
		}
		if len(res.AllowUsers) > 0 {
			if allowSet[uname] {
				u.info.AllowedInSSH = "allowed"
			} else {
				u.info.AllowedInSSH = "denied"
			}
		} else {
			u.info.AllowedInSSH = "unrestricted"
		}
		res.Users = append(res.Users, u.info)
	}

	if res.CurrentUser != "root" && len(res.SudoRules) == 0 {
		res.Notes = append(res.Notes, fmt.Sprintf("Connected as %q (non-root); /etc/sudoers.d or other users' ~/.ssh/authorized_keys may require passwordless sudo or root to read.", res.CurrentUser))
	}
	return res
}

