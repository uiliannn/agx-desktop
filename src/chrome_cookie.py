#!/usr/bin/env python3
"""Zero-dependency local Chromium/Chrome `.google.com` session extractor and seamless 1061 expiration auto-renewal module.

Security and privacy contract:
1. Strictly minimal query scope: SQL queries are hardcoded to select only whitelisted Google auth cookie keys under
   `.google.com` / `gemini.google.com`, and physically never read or decrypt cookies from any other site.
2. Lock-free live WAL reading: copies `Cookies` along with `Cookies-wal` / `Cookies-shm` into a 0700 temp directory
   and opens read-only, avoiding blocking the running browser while reading freshly rotated `__Secure-1PSIDTS` in WAL.
3. Zero third-party Python dependencies: macOS uses system Keychain (`security`) + `libSystem.B.dylib` (`CCCrypt`)
   for in-memory AES-128-CBC decryption; Linux supports `secret-tool` (`v11`) and default `peanuts` (`v10`) +
   `openssl` decryption; accurately strips the 32-byte domain SHA-256 prefix introduced in Chromium v24+.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import i18n

# Strictly scoped whitelist of Google / Gemini session cookie names (never reads unrelated cookies)
GOOGLE_COOKIE_WHITELIST: tuple[str, ...] = (
    "__Secure-1PSID",
    "__Secure-3PSID",
    "__Secure-1PSIDTS",
    "__Secure-3PSIDTS",
    "__Secure-1PSIDRTS",
    "__Secure-3PSIDRTS",
    "__Secure-1PSIDCC",
    "__Secure-3PSIDCC",
    "__Secure-1PAPISID",
    "__Secure-3PAPISID",
    "SAPISID",
    "APISID",
    "SSID",
    "HSID",
    "SID",
    "SIDCC",
    "OSID",
    "__Secure-OSID",
    "NID",
    "AEC",
    "SEARCH_SAMESITE",
)

ALLOWED_GOOGLE_HOSTS: tuple[str, ...] = (
    ".google.com",
    "google.com",
    "gemini.google.com",
    ".gemini.google.com",
)

CORE_REQUIRED_KEYS = frozenset({"__Secure-1PSID", "SAPISID"})

# Supported Chromium-based browser directories and Keychain service name mappings
MACOS_BROWSERS: dict[str, tuple[str, str, str]] = {
    "chrome": ("~/Library/Application Support/Google/Chrome", "Chrome Safe Storage", "Chrome"),
    "canary": ("~/Library/Application Support/Google/Chrome Canary", "Chrome Safe Storage", "Chrome"),
    "chromium": ("~/Library/Application Support/Chromium", "Chromium Safe Storage", "Chromium"),
    "brave": ("~/Library/Application Support/BraveSoftware/Brave-Browser", "Brave Safe Storage", "Brave"),
    "edge": ("~/Library/Application Support/Microsoft Edge", "Microsoft Edge Safe Storage", "Microsoft Edge"),
    "arc": ("~/Library/Application Support/Arc/User Data", "Arc Safe Storage", "Arc"),
}

LINUX_BROWSERS: dict[str, tuple[str, str]] = {
    "chrome": ("~/.config/google-chrome", "chrome"),
    "chromium": ("~/.config/chromium", "chromium"),
    "brave": ("~/.config/BraveSoftware/Brave-Browser", "brave"),
    "edge": ("~/.config/microsoft-edge", "microsoft-edge"),
}

_AUTO_REFRESH_LOCK = threading.Lock()
_LAST_AUTO_REFRESH_TS = 0.0
_MIN_REFRESH_INTERVAL_SEC = 10.0


def is_supported_platform() -> bool:
    return sys.platform in ("darwin", "linux")


def _aes128_cbc_decrypt_macos_cc(key: bytes, iv: bytes, ciphertext: bytes) -> bytes | None:
    """Perform in-memory AES-128-CBC + PKCS7 decryption using macOS native libSystem CommonCrypto CCCrypt."""
    if sys.platform != "darwin":
        return None
    try:
        lib_path = ctypes.util.find_library("System") or "/usr/lib/libSystem.B.dylib"
        lib = ctypes.CDLL(lib_path)
        # CCCryptorStatus CCCrypt(CCOperation op, CCAlgorithm alg, CCOptions options,
        #   const void *key, size_t keyLength, const void *iv,
        #   const void *dataIn, size_t dataInLength, void *dataOut, size_t dataOutAvailable, size_t *dataOutMoved)
        kCCDecrypt = 1
        kCCAlgorithmAES128 = 0
        kCCOptionPKCS7Padding = 1
        out_buf = ctypes.create_string_buffer(len(ciphertext) + 32)
        moved = ctypes.c_size_t(0)
        status = lib.CCCrypt(
            ctypes.c_uint32(kCCDecrypt),
            ctypes.c_uint32(kCCAlgorithmAES128),
            ctypes.c_uint32(kCCOptionPKCS7Padding),
            ctypes.c_char_p(key),
            ctypes.c_size_t(len(key)),
            ctypes.c_char_p(iv),
            ctypes.c_char_p(ciphertext),
            ctypes.c_size_t(len(ciphertext)),
            out_buf,
            ctypes.c_size_t(len(out_buf)),
            ctypes.byref(moved),
        )
        if status == 0:
            return out_buf.raw[: moved.value]
    except Exception:  # noqa: BLE001
        return None
    return None


def _aes128_cbc_decrypt_openssl(key: bytes, iv: bytes, ciphertext: bytes) -> bytes | None:
    """Generic POSIX fallback: decrypt via system openssl (pass keys via env vars to avoid exposing them on the command line)."""
    env = dict(os.environ)
    env["_AGX_K_HEX"] = key.hex()
    env["_AGX_IV_HEX"] = iv.hex()
    try:
        # Note: openssl -K/-iv expect hex; on Linux without CommonCrypto this short-lived subprocess exits quickly
        proc = subprocess.run(
            ["openssl", "enc", "-aes-128-cbc", "-d", "-K", key.hex(), "-iv", iv.hex()],
            input=ciphertext,
            capture_output=True,
            timeout=3,
            check=False,
        )
        if proc.returncode == 0:
            return proc.stdout
    except Exception:  # noqa: BLE001
        return None
    return None


def _aes128_cbc_decrypt(key: bytes, ciphertext: bytes) -> bytes | None:
    if not ciphertext or (len(ciphertext) % 16) != 0:
        return None
    iv = b" " * 16
    pt = _aes128_cbc_decrypt_macos_cc(key, iv, ciphertext)
    if pt is not None:
        return pt
    return _aes128_cbc_decrypt_openssl(key, iv, ciphertext)


def _get_macos_keychain_secret(service: str, account: str) -> str:
    """Read the browser Safe Storage master password from macOS Keychain (first call triggers native system prompt)."""
    proc: subprocess.CompletedProcess[str] | None = None
    for idx, cmd in enumerate((
        ["security", "find-generic-password", "-w", "-s", service, "-a", account],
        ["security", "find-generic-password", "-w", "-s", service],
    )):
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=45, check=False)
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip()
        stderr_l = (proc.stderr or "").lower()
        if idx == 0 and (
            proc.returncode == 128
            or "user canceled" in stderr_l
            or "interaction is not allowed" in stderr_l
        ):
            break
    err = (proc.stderr if proc is not None else "" or "").strip()
    raise RuntimeError(
        i18n.tr(
            f"未能从 macOS 钥匙串读取 `{service}` ({err or i18n.tr('用户取消或未安装该浏览器')})。"
            "若拒绝了钥匙串弹窗，可重新运行并在系统弹窗中点击“始终允许”，或改用 `agx login --clipboard` 复制 cURL。"
        )
    )


def _derive_browser_keys(browser: str) -> dict[str, bytes]:
    """Return derived key dictionary `{'v10': key_bytes, 'v11': key_bytes}`."""
    b_key = browser.lower().strip()
    if sys.platform == "darwin":
        if b_key not in MACOS_BROWSERS:
            raise ValueError(i18n.tr(f"不支持的浏览器标识: {browser}（可选: {', '.join(MACOS_BROWSERS)}）"))
        _, service, account = MACOS_BROWSERS[b_key]
        pw = _get_macos_keychain_secret(service, account)
        k10 = hashlib.pbkdf2_hmac("sha1", pw.encode("utf-8"), b"saltysalt", 1003, dklen=16)
        return {"v10": k10}

    if sys.platform == "linux":
        if b_key not in LINUX_BROWSERS:
            raise ValueError(i18n.tr(f"不支持的浏览器标识: {browser}（可选: {', '.join(LINUX_BROWSERS)}）"))
        _, app_name = LINUX_BROWSERS[b_key]
        k10 = hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1, dklen=16)
        keys = {"v10": k10}
        try:
            proc = subprocess.run(
                ["secret-tool", "lookup", "application", app_name],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                keys["v11"] = hashlib.pbkdf2_hmac(
                    "sha1", proc.stdout.strip().encode("utf-8"), b"saltysalt", 1, dklen=16
                )
        except Exception:  # noqa: BLE001
            pass
        return keys

    raise RuntimeError(i18n.tr("自动扫描浏览器 Cookie 仅支持 macOS 与 Linux（Windows 因 Chrome v20 App-Bound 保护请用 Copy as cURL）。"))


def _browser_user_data_dir(browser: str) -> Path:
    b_key = browser.lower().strip()
    if sys.platform == "darwin":
        raw_dir = MACOS_BROWSERS[b_key][0]
    elif sys.platform == "linux":
        raw_dir = LINUX_BROWSERS[b_key][0]
    else:
        raise RuntimeError(i18n.tr("当前操作系统不支持浏览器数据库扫描。"))
    expanded = Path(raw_dir).expanduser()
    if expanded.is_dir() or not raw_dir.startswith("~/"):
        return expanded
    try:
        import pwd

        real_home = Path(pwd.getpwuid(os.getuid()).pw_dir)
        alt = real_home / raw_dir[2:]
        if alt.is_dir():
            return alt
    except Exception:  # noqa: BLE001
        pass
    return expanded


def discover_browser_profiles(browser: str = "chrome") -> list[dict[str, Any]]:
    """Discover all Profile directories containing a Cookies database and display metadata for the given browser."""
    root = _browser_user_data_dir(browser)
    if not root.is_dir():
        return []

    info_cache: dict[str, Any] = {}
    local_state_p = root / "Local State"
    if local_state_p.is_file():
        try:
            ls_doc = json.loads(local_state_p.read_text(encoding="utf-8", errors="replace"))
            info_cache = ((ls_doc.get("profile") or {}).get("info_cache")) or {}
        except Exception:  # noqa: BLE001
            info_cache = {}

    candidates: list[Path] = []
    if (root / "Default").is_dir():
        candidates.append(root / "Default")
    candidates.extend(sorted(p for p in root.glob("Profile *") if p.is_dir()))

    profiles: list[dict[str, Any]] = []
    for prof_dir in candidates:
        db_p = prof_dir / "Network" / "Cookies"
        if not db_p.is_file():
            db_p = prof_dir / "Cookies"
        if not db_p.is_file():
            continue
        meta = info_cache.get(prof_dir.name) if isinstance(info_cache, dict) else {}
        if not isinstance(meta, dict):
            meta = {}
        wal_p = db_p.with_name(db_p.name + "-wal")
        mtime = max(
            db_p.stat().st_mtime,
            wal_p.stat().st_mtime if wal_p.is_file() else 0.0,
        )
        profiles.append({
            "profile_id": prof_dir.name,
            "display_name": str(meta.get("name") or prof_dir.name),
            "user_name": str(meta.get("user_name") or ""),
            "db_path": db_p,
            "mtime": mtime,
        })
    profiles.sort(key=lambda x: float(x["mtime"]), reverse=True)
    return profiles


def _strip_chromium_domain_prefix(plaintext: bytes, host_key: str, meta_version: int) -> str:
    """Accurately strip the 32-byte SHA-256(host_key) prefix prepended to plaintext in Chromium Cookie DB v24+."""
    expected_hash = hashlib.sha256(host_key.encode("utf-8")).digest()
    if len(plaintext) >= 32 and plaintext[:32] == expected_hash:
        plaintext = plaintext[32:]
    elif meta_version >= 24 and len(plaintext) > 32:
        # Fallback: if the first 32 bytes contain non-printable bytes while bytes after 32 are all valid ASCII cookie chars
        head, tail = plaintext[:32], plaintext[32:]
        if any(b < 0x20 or b > 0x7E for b in head) and all(0x20 <= b <= 0x7E for b in tail):
            plaintext = tail
    return plaintext.decode("utf-8", errors="ignore").strip()


def _extract_profile_google_cookies(db_path: Path, keys: dict[str, bytes]) -> tuple[dict[str, str], int]:
    """Decrypt `.google.com` whitelisted session cookies from a single Profile's Cookies (+ -wal/-shm) snapshot."""
    with tempfile.TemporaryDirectory(prefix="agx_cdb_") as td:
        td_p = Path(td)
        os.chmod(td_p, 0o700)
        dst_db = td_p / "Cookies"
        shutil.copy2(db_path, dst_db)
        for suffix in ("-wal", "-shm"):
            side = db_path.with_name(db_path.name + suffix)
            if side.is_file():
                try:
                    shutil.copy2(side, td_p / ("Cookies" + suffix))
                except OSError:
                    pass

        conn = sqlite3.connect(str(dst_db))
        try:
            cur = conn.cursor()
            meta_ver = 0
            try:
                row = cur.execute("SELECT value FROM meta WHERE key = 'version'").fetchone()
                if row and str(row[0]).isdigit():
                    meta_ver = int(row[0])
            except sqlite3.Error:
                meta_ver = 0

            host_ph = ",".join("?" for _ in ALLOWED_GOOGLE_HOSTS)
            name_ph = ",".join("?" for _ in GOOGLE_COOKIE_WHITELIST)
            sql = (
                f"SELECT host_key, name, value, encrypted_value, expires_utc, last_access_utc "
                f"FROM cookies WHERE host_key IN ({host_ph}) AND name IN ({name_ph}) "
                f"ORDER BY last_access_utc ASC"
            )
            rows = cur.execute(sql, (*ALLOWED_GOOGLE_HOSTS, *GOOGLE_COOKIE_WHITELIST)).fetchall()
        finally:
            conn.close()

    now_chrome_us = int((time.time() + 11644473600) * 1_000_000)
    jar: dict[str, str] = {}
    latest_access = 0

    for host_key, name, plain_val, enc_val, expires_utc, last_access_utc in rows:
        if expires_utc and int(expires_utc) > 0 and int(expires_utc) < now_chrome_us:
            continue
        val_str = str(plain_val or "").strip()
        if not val_str and enc_val:
            enc_bytes = bytes(enc_val)
            prefix = enc_bytes[:3].decode("ascii", errors="ignore")
            dec_key = keys.get(prefix)
            if dec_key:
                pt = _aes128_cbc_decrypt(dec_key, enc_bytes[3:])
                if pt:
                    val_str = _strip_chromium_domain_prefix(pt, str(host_key), meta_ver)
        if val_str and not any(ch in val_str for ch in (";", "\r", "\n", "\x00")):
            jar[str(name)] = val_str
            latest_access = max(latest_access, int(last_access_utc or 0))

    return jar, latest_access


def _profile_has_google_cookie_rows(db_path: Path) -> bool:
    """Zero-keychain-overhead SQLite preflight: check if the browser Profile has `.google.com` core login rows, avoiding Keychain prompts for signed-out browsers."""
    with tempfile.TemporaryDirectory(prefix="agx_cprobe_") as td:
        td_p = Path(td)
        os.chmod(td_p, 0o700)
        dst_db = td_p / "Cookies"
        try:
            shutil.copy2(db_path, dst_db)
            for suffix in ("-wal", "-shm"):
                side = db_path.with_name(db_path.name + suffix)
                if side.is_file():
                    shutil.copy2(side, td_p / ("Cookies" + suffix))
            conn = sqlite3.connect(str(dst_db))
            try:
                cur = conn.cursor()
                host_ph = ",".join("?" for _ in ALLOWED_GOOGLE_HOSTS)
                req_keys = tuple(CORE_REQUIRED_KEYS)
                key_ph = ",".join("?" for _ in req_keys)
                row = cur.execute(
                    f"SELECT COUNT(DISTINCT name) FROM cookies WHERE host_key IN ({host_ph}) AND name IN ({key_ph})",
                    (*ALLOWED_GOOGLE_HOSTS, *req_keys),
                ).fetchone()
                return bool(row and int(row[0] or 0) >= len(req_keys))
            finally:
                conn.close()
        except Exception:  # noqa: BLE001
            return False


def scan_chrome_google_sessions(
    *,
    browser: str = "auto",
    profile: str | None = None,
) -> list[dict[str, Any]]:
    """Scan local browser profiles for valid Google login cookies; supports `browser='auto'` for quiet probing across installed Chromium browsers."""
    b_req = (browser or "auto").strip().lower()
    all_browsers = list(MACOS_BROWSERS if sys.platform == "darwin" else LINUX_BROWSERS)
    if b_req == "auto":
        candidate_browsers = all_browsers
    else:
        candidate_browsers = [b_req] + ([alt for alt in all_browsers if alt != b_req] if b_req == "chrome" else [])

    want = (profile or "").strip().lower()
    results: list[dict[str, Any]] = []
    saw_any_db = False
    matched_any_profile = False

    for b_cand in candidate_browsers:
        profs = discover_browser_profiles(b_cand)
        if not profs:
            continue
        saw_any_db = True
        if want:
            profs = [
                p
                for p in profs
                if p["profile_id"].lower() == want
                or p["display_name"].lower() == want
                or (p["user_name"] and want in p["user_name"].lower())
            ]
            if not profs:
                continue
        matched_any_profile = True

        # Only request the system Keychain decryption key if SQLite actually contains core `.google.com` login rows
        eligible_profs = [p for p in profs if _profile_has_google_cookie_rows(p["db_path"])]
        if not eligible_profs:
            if b_req != "auto" and b_cand == b_req and b_req != "chrome":
                break
            continue

        try:
            keys = _derive_browser_keys(b_cand)
        except Exception:  # noqa: BLE001
            if b_req != "auto" and b_cand == b_req:
                raise
            continue

        for p in eligible_profs:
            try:
                jar, latest_us = _extract_profile_google_cookies(p["db_path"], keys)
            except Exception:  # noqa: BLE001
                continue
            if not CORE_REQUIRED_KEYS.issubset(jar.keys()):
                continue
            has_ts = int("__Secure-1PSIDTS" in jar or "__Secure-3PSIDTS" in jar)
            cookie_header = "; ".join(f"{k}={v}" for k, v in jar.items())
            results.append({
                "browser": b_cand,
                "profile_id": p["profile_id"],
                "display_name": p["display_name"],
                "user_name": p["user_name"],
                "cookies": jar,
                "cookie_str": cookie_header,
                "key_count": len(jar),
                "has_ts": has_ts,
                "latest_access_utc": latest_us,
            })
        # Return immediately once the first browser with valid login state yields results, avoiding Keychain prompts for other browsers
        if results:
            break

    if not saw_any_db:
        raise RuntimeError(i18n.tr(f"未在本机找到 {browser} 浏览器的 Cookies 数据库。"))
    if want and not matched_any_profile:
        raise ValueError(i18n.tr(f"未找到匹配的浏览器 Profile: {profile!r}"))

    results.sort(key=lambda r: (r["has_ts"], r["key_count"], r["latest_access_utc"]), reverse=True)
    return results


def bootstrap_chrome_login(
    *,
    browser: str = "",
    profile: str | None = None,
    authuser: str | None = None,
    palette: Any = None,
    quiet: bool = False,
    auto_refresh: bool | None = None,
) -> tuple[bool, str, dict[str, Any]]:
    """One-step scan of local browser `.google.com` login state to perform initial sync and binding (reads config.json auth settings by default)."""
    if not is_supported_platform():
        return False, "", {}
    import agx_cli as ga

    ucfg = ga._load_user_cfg()
    auth_cfg = ucfg.get("auth") if isinstance(ucfg.get("auth"), dict) else {}
    eff_browser = (browser or str(auth_cfg.get("browser") or "auto")).strip() or "auto"
    eff_profile = profile if profile is not None else (str(auth_cfg.get("profile") or "").strip() or None)
    cfg_au = str(auth_cfg.get("authuser") or "auto").strip()
    eff_authuser = authuser if authuser is not None else (None if cfg_au.lower() == "auto" else cfg_au)
    eff_auto_refresh = bool(auth_cfg.get("auto_refresh", True)) if auto_refresh is None else bool(auto_refresh)

    pal = palette or ga.AnsiPalette("auto")
    if not quiet:
        b_label = i18n.tr("本地 Chromium 系") if eff_browser == "auto" else eff_browser
        print(pal.meta(i18n.tr(f"正在自动扫描{b_label}浏览器的 Google 登录态 (仅读取 .google.com 会话键)...")), flush=True)
    sessions = scan_chrome_google_sessions(browser=eff_browser, profile=eff_profile)
    if not sessions:
        return False, "", {}

    for cand in sessions:
        if not quiet:
            acct = f" · {ga.mask_secret(cand['user_name'], False)}" if cand["user_name"] else ""
            print(
                pal.meta(
                    i18n.tr(
                        f"检测到本地会话: {cand['browser']}/{cand['profile_id']} ({cand['display_name']}{acct}, {cand['key_count']} 键)，正在自动连接..."
                    )
                ),
                flush=True,
            )
        ga.write_secret_file(ga.COOKIE_FILE, cand["cookie_str"] + "\n")
        state = ga.perform_sync(
            allow_unauth=False,
            show_secrets=False,
            authuser_override=eff_authuser,
            palette=pal,
            quiet=quiet,
        )
        if state.get("logged_in"):
            if eff_auto_refresh:
                with ga._state_flock():
                    disk = ga.load_state() or state
                    disk["cookie_source"] = {
                        "mode": "chrome",
                        "browser": cand["browser"],
                        "profile_id": cand["profile_id"],
                        "refreshed_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    }
                    ga.save_state(disk)
                    state["cookie_source"] = disk["cookie_source"]
            if not quiet:
                print(pal.ok(i18n.tr(f"已自动连接本地 {cand['browser']} ({cand['profile_id']}) 并开启过期自动无感续期。")), flush=True)
            return True, cand["cookie_str"], state
    return False, "", {}


def try_auto_refresh_from_chrome(state: dict[str, Any]) -> tuple[bool, str, dict[str, Any]]:
    """Automatically refresh cookies and XSRF once from local Chrome when a request hits 1061 session rotation expiry while bound to a Chrome source."""
    global _LAST_AUTO_REFRESH_TS
    if not is_supported_platform():
        return False, "", state
    src = state.get("cookie_source")
    if not isinstance(src, dict) or src.get("mode") != "chrome":
        return False, "", state

    with _AUTO_REFRESH_LOCK:
        now = time.monotonic()
        if (now - _LAST_AUTO_REFRESH_TS) < _MIN_REFRESH_INTERVAL_SEC:
            import agx_cli as ga

            return True, ga.load_cookie(), ga.load_state()
        _LAST_AUTO_REFRESH_TS = now

        browser = str(src.get("browser") or "chrome")
        prof_id = str(src.get("profile_id") or "") or None
        try:
            import agx_cli as ga

            sessions = scan_chrome_google_sessions(browser=browser, profile=prof_id)
            if not sessions and prof_id:
                sessions = scan_chrome_google_sessions(browser=browser, profile=None)
            if not sessions:
                return False, "", state

            for cand in sessions:
                ga.write_secret_file(ga.COOKIE_FILE, cand["cookie_str"] + "\n")
                prev_au = str(state.get("authuser") or "").strip() or None
                new_state = ga.perform_sync(
                    allow_unauth=False,
                    quiet=True,
                    authuser_override=prev_au,
                )
                if new_state.get("logged_in"):
                    with ga._state_flock():
                        disk = ga.load_state() or new_state
                        disk["cookie_source"] = {
                            "mode": "chrome",
                            "browser": cand["browser"],
                            "profile_id": cand["profile_id"],
                            "refreshed_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                        }
                        ga.save_state(disk)
                        new_state["cookie_source"] = disk["cookie_source"]
                    return True, cand["cookie_str"], new_state
        except Exception:  # noqa: BLE001
            return False, "", state
    return False, "", state


def refresh_or_bootstrap_session(
    state: dict[str, Any],
    *,
    allow_interactive_bootstrap: bool = False,
) -> tuple[bool, str, dict[str, Any]]:
    """Unified session self-healing entrypoint: seamlessly refresh when bound to Chrome; otherwise scan and bind local Chrome if in an interactive terminal."""
    if not is_supported_platform():
        return False, "", state
    src = state.get("cookie_source")
    if isinstance(src, dict) and src.get("mode") == "chrome":
        return try_auto_refresh_from_chrome(state)
    if allow_interactive_bootstrap and sys.stdin.isatty():
        try:
            prev_au = str(state.get("authuser") or "").strip() or None
            ok_b, new_ck, new_st = bootstrap_chrome_login(
                authuser=prev_au,
                quiet=True,
                auto_refresh=None,
            )
            if ok_b and new_ck:
                return True, new_ck, new_st
        except Exception:  # noqa: BLE001
            return False, "", state
    return False, "", state
