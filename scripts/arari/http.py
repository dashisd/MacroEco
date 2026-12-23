"""A-RARI v2.0 采集层：HTTP、重试、最小 xlsx 解析。仅用标准库。"""

from __future__ import annotations

import gzip
import io
import json
import random
import shutil
import ssl
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import xml.etree.ElementTree as ET

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36"
)

_SSL = ssl.create_default_context()
_SSL_INSECURE = ssl._create_unverified_context()


class FetchError(RuntimeError):
    """接口不可用；调用方必须记 NA，不得填 0。"""


def _curl(url: str, headers: dict, timeout: int) -> bytes:
    """urllib 被 WAF 按 TLS 指纹拦截时，退回系统 curl（Windows 自带）。"""
    exe = shutil.which("curl.exe") or shutil.which("curl")
    if not exe:
        raise FetchError("curl 不可用，无法绕过 403")
    cmd = [exe, "-sS", "-f", "-L", "--compressed", "--max-time", str(timeout)]
    for k, v in headers.items():
        if k.lower() == "accept-encoding":
            continue
        cmd += ["-H", f"{k}: {v}"]
    cmd.append(url)
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=timeout + 10)
    except subprocess.TimeoutExpired as exc:
        raise FetchError(f"curl timeout: {url}") from exc
    if proc.returncode != 0 or not proc.stdout:
        err = (proc.stderr or b"").decode("utf-8", "replace")[:200]
        raise FetchError(f"curl failed ({proc.returncode}): {err}")
    return proc.stdout


def http(
    url: str,
    *,
    method: str = "GET",
    form: dict | None = None,
    headers: dict | None = None,
    timeout: int = 30,
    retries: int = 4,
    insecure: bool = False,
    delay: float = 1.2,
) -> bytes:
    hdrs = {"User-Agent": UA, "Accept": "*/*", "Accept-Encoding": "gzip"}
    hdrs.update(headers or {})
    body = urllib.parse.urlencode(form).encode() if form else None
    if body:
        hdrs["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"

    last: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, data=body, headers=hdrs, method=method)
            ctx = _SSL_INSECURE if insecure else _SSL
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                return raw
        except (urllib.error.URLError, ConnectionError, TimeoutError, OSError, ssl.SSLError) as exc:
            last = exc
            if attempt == retries - 1:
                break
            time.sleep(delay * (2**attempt) + random.random() * 0.4)
    if isinstance(last, urllib.error.HTTPError) and last.code in (403, 429):
        try:
            return _curl(url, hdrs, timeout)
        except FetchError as exc:
            raise FetchError(f"{method} {url} failed: {last}; {exc}") from exc
    raise FetchError(f"{method} {url} failed: {last}")


def get_json(url: str, **kwargs):
    raw = http(url, **kwargs)
    text = raw.decode("utf-8-sig", "replace").strip()
    if text.startswith("cb(") or text.startswith("cb ("):
        text = text[text.find("(") + 1 : text.rfind(")")]
    if text.startswith("var "):
        text = text[text.find("=") + 1 :].strip().rstrip(";")
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        snippet = " ".join(text[:120].split())
        raise FetchError(f"响应不是 JSON（疑似 WAF 拦截页）: {snippet}") from exc


def get_text(url: str, **kwargs) -> str:
    return http(url, **kwargs).decode("utf-8-sig", "replace")


_N = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def _col_index(ref: str) -> int:
    letters = "".join(ch for ch in ref if ch.isalpha())
    idx = 0
    for ch in letters:
        idx = idx * 26 + (ord(ch.upper()) - 64)
    return idx - 1


def read_xlsx_rows(raw: bytes) -> list[list[str]]:
    """读取 xlsx 首个工作表；支持 sharedStrings 与 inlineStr（深交所报表两种都用）。"""
    try:
        book = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile as exc:
        raise FetchError(f"not an xlsx payload: {raw[:60]!r}") from exc

    shared: list[str] = []
    if "xl/sharedStrings.xml" in book.namelist():
        root = ET.fromstring(book.read("xl/sharedStrings.xml"))
        for si in root.findall(f"{_N}si"):
            shared.append("".join(t.text or "" for t in si.iter(f"{_N}t")))

    sheets = sorted(n for n in book.namelist() if n.startswith("xl/worksheets/sheet"))
    if not sheets:
        raise FetchError("xlsx without worksheet")
    root = ET.fromstring(book.read(sheets[0]))

    out: list[list[str]] = []
    for row in root.iter(f"{_N}row"):
        cells: dict[int, str] = {}
        for cell in row.findall(f"{_N}c"):
            idx = _col_index(cell.get("r", "A1"))
            kind = cell.get("t")
            if kind == "inlineStr":
                value = "".join(t.text or "" for t in cell.iter(f"{_N}t"))
            else:
                node = cell.find(f"{_N}v")
                value = node.text if node is not None else ""
                if kind == "s" and value:
                    value = shared[int(value)]
            cells[idx] = value
        if not cells:
            out.append([])
            continue
        width = max(cells) + 1
        out.append([cells.get(i, "") for i in range(width)])
    return out


def write_text(path, text: str) -> None:
    from pathlib import Path

    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
