package pgbackup

import (
	"compress/gzip"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const encMagicHeader = "PLANIQ_AES256_V1"

func deriveAESKey(passphrase string, salt []byte) []byte {
	// Iterative SHA-256 key derivation (100,000 rounds)
	h := sha256.New()
	h.Write(salt)
	h.Write([]byte(passphrase))
	key := h.Sum(nil)
	for i := 0; i < 100000; i++ {
		h.Reset()
		h.Write(key)
		h.Write(salt)
		key = h.Sum(nil)
	}
	return key
}

// EncryptBackupFileAES256 encrypts srcPath into srcPath + ".enc" using AES-256-GCM.
func EncryptBackupFileAES256(srcPath, passphrase string) (string, error) {
	if strings.TrimSpace(srcPath) == "" {
		return "", fmt.Errorf("source file path is required")
	}
	if len(passphrase) < 4 {
		return "", fmt.Errorf("passphrase must be at least 4 characters")
	}
	plain, err := os.ReadFile(srcPath)
	if err != nil {
		return "", fmt.Errorf("read backup file: %w", err)
	}

	salt := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return "", err
	}
	key := deriveAESKey(passphrase, salt)

	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}

	sealed := gcm.Seal(nil, nonce, plain, nil)
	outPath := srcPath + ".enc"

	var buf []byte
	buf = append(buf, []byte(encMagicHeader)...)
	buf = append(buf, salt...)
	buf = append(buf, nonce...)
	buf = append(buf, sealed...)

	if err := os.WriteFile(outPath, buf, 0o600); err != nil {
		return "", fmt.Errorf("write encrypted file: %w", err)
	}
	return outPath, nil
}

// DecryptBackupFileAES256 decrypts an AES-256-GCM ".enc" backup file back to its original path.
func DecryptBackupFileAES256(encPath, passphrase string) (string, error) {
	if strings.TrimSpace(encPath) == "" {
		return "", fmt.Errorf("encrypted file path is required")
	}
	data, err := os.ReadFile(encPath)
	if err != nil {
		return "", fmt.Errorf("read encrypted file: %w", err)
	}
	hdrLen := len(encMagicHeader)
	if len(data) < hdrLen+16+12 || string(data[:hdrLen]) != encMagicHeader {
		return "", fmt.Errorf("invalid PlanIQ encrypted backup header")
	}

	salt := data[hdrLen : hdrLen+16]
	key := deriveAESKey(passphrase, salt)
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonceSize := gcm.NonceSize()
	if len(data) < hdrLen+16+nonceSize {
		return "", fmt.Errorf("corrupted encrypted file")
	}
	nonce := data[hdrLen+16 : hdrLen+16+nonceSize]
	ciphertext := data[hdrLen+16+nonceSize:]

	plain, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return "", fmt.Errorf("decryption failed (wrong passphrase or corrupted file)")
	}

	outPath := strings.TrimSuffix(encPath, ".enc")
	if outPath == encPath {
		outPath = encPath + ".decrypted"
	}
	if err := os.WriteFile(outPath, plain, 0o644); err != nil {
		return "", fmt.Errorf("write decrypted file: %w", err)
	}
	return outPath, nil
}

// CompressBackupParallel compresses a plain/tar backup file using multi-threaded `zstd -T0`
// or `pigz` if available, falling back to Go's built-in gzip.
func CompressBackupParallel(ctx context.Context, srcPath, method string) (string, string, error) {
	m := strings.ToLower(strings.TrimSpace(method))
	if m == "" {
		m = "zstd"
	}
	qCtx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()

	if m == "zstd" {
		if bin, err := exec.LookPath("zstd"); err == nil {
			outPath := srcPath + ".zst"
			cmd := exec.CommandContext(qCtx, bin, "-T0", "-3", "-f", srcPath, "-o", outPath)
			if out, cErr := cmd.CombinedOutput(); cErr != nil {
				return "", "", fmt.Errorf("zstd -T0 failed: %w (%s)", cErr, string(out))
			}
			return outPath, "zstd -T0 (multi-threaded)", nil
		}
	}

	if bin, err := exec.LookPath("pigz"); err == nil {
		cmd := exec.CommandContext(qCtx, bin, "-k", "-f", srcPath)
		if out, cErr := cmd.CombinedOutput(); cErr != nil {
			return "", "", fmt.Errorf("pigz failed: %w (%s)", cErr, string(out))
		}
		return srcPath + ".gz", "pigz (parallel gzip)", nil
	}

	// Built-in Go gzip fallback
	inFile, err := os.Open(srcPath)
	if err != nil {
		return "", "", err
	}
	defer inFile.Close()

	outPath := srcPath + ".gz"
	outFile, err := os.Create(outPath)
	if err != nil {
		return "", "", err
	}
	defer outFile.Close()

	gw := gzip.NewWriter(outFile)
	if _, err := io.Copy(gw, inFile); err != nil {
		_ = gw.Close()
		return "", "", err
	}
	if err := gw.Close(); err != nil {
		return "", "", err
	}
	return outPath, "builtin gzip", nil
}

// SyncBackupOffsite uploads a backup file/directory to S3 (s3://...), remote SSH/SCP (user@host:/path),
// or copies it to a secondary local/NAS directory.
func SyncBackupOffsite(ctx context.Context, srcPath, targetUri string) (string, error) {
	src := strings.TrimSpace(srcPath)
	dst := strings.TrimSpace(targetUri)
	if src == "" || dst == "" {
		return "", fmt.Errorf("source path and offsite destination are required")
	}
	qCtx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()

	if strings.HasPrefix(dst, "s3://") {
		awsBin, err := exec.LookPath("aws")
		if err != nil {
			return "", fmt.Errorf("aws CLI not found in PATH; install AWS CLI to upload to s3://")
		}
		info, stErr := os.Stat(src)
		if stErr != nil {
			return "", stErr
		}
		var args []string
		if info.IsDir() {
			args = []string{"s3", "cp", "--recursive", src, strings.TrimRight(dst, "/") + "/" + filepath.Base(src)}
		} else {
			args = []string{"s3", "cp", src, strings.TrimRight(dst, "/") + "/" + filepath.Base(src)}
		}
		cmd := exec.CommandContext(qCtx, awsBin, args...)
		if out, cErr := cmd.CombinedOutput(); cErr != nil {
			return "", fmt.Errorf("aws s3 cp failed: %w (%s)", cErr, strings.TrimSpace(string(out)))
		}
		return fmt.Sprintf("Uploaded %s to %s", filepath.Base(src), dst), nil
	}

	if strings.Contains(dst, ":") && !strings.HasPrefix(dst, "/") && (len(dst) < 2 || dst[1] != ':') {
		scpBin, err := exec.LookPath("scp")
		if err != nil {
			return "", fmt.Errorf("scp not found in PATH")
		}
		cmd := exec.CommandContext(qCtx, scpBin, "-r", src, dst)
		if out, cErr := cmd.CombinedOutput(); cErr != nil {
			return "", fmt.Errorf("scp failed: %w (%s)", cErr, strings.TrimSpace(string(out)))
		}
		return fmt.Sprintf("Transferred %s via scp to %s", filepath.Base(src), dst), nil
	}

	// Local / NAS mount directory copy
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return "", err
	}
	destFile := filepath.Join(dst, filepath.Base(src))
	in, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer in.Close()
	out, err := os.Create(destFile)
	if err != nil {
		return "", err
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return "", err
	}
	return fmt.Sprintf("Copied %s to %s", filepath.Base(src), destFile), nil
}
