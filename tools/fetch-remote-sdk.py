#!/usr/bin/env python3
"""Fetch Tencent's Windows QQ remote-assist plugin for the Wine PPAPI bridge.

Downloads the official Windows QQ installer from Tencent, extracts
qremoting_sdk.dll (the application/x-ppapi-remoteSDK component) and its
qremoting_bugly folder into the user data directory used by the launcher.

Usage:
  python3 tools/fetch-remote-sdk.py
  python3 tools/fetch-remote-sdk.py --dest ~/.local/share/linuxqq-wayland-fix/remote
  python3 tools/fetch-remote-sdk.py --installer /path/to/QQ_x64.exe
"""
import argparse
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from urllib.parse import urlsplit

MANIFEST_URL = "https://qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/pcConfig.json"
SIGN_URL = "https://im.qq.com/http2rpc/gotrpc/noauth/trpc.qqntv2.urlsign.UrlSign/GetSign"


def http_json(url, data=None, headers=None):
    req = urllib.request.Request(url, data=data, headers=headers or {})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def signed_installer_url(manifest_url):
    cfg = http_json(manifest_url, headers={"User-Agent": "Mozilla/5.0"})
    url = cfg["Windows"]["ntDownloadX64Url"]
    body = json.dumps({"url": url}).encode()
    headers = {
        "Content-Type": "application/json",
        "x-oidb": '{"uint32_command":"0x9b8e","uint32_service_type":1}',
        "Origin": "https://im.qq.com",
        "Referer": "https://im.qq.com/",
        "User-Agent": "Mozilla/5.0",
    }
    reply = http_json(SIGN_URL, data=body, headers=headers)
    signed = reply.get("data", {}).get("url")
    if not signed:
        raise SystemExit("Tencent did not return a signed download URL")
    a, b = urlsplit(url), urlsplit(signed)
    if b.scheme != "https" or (b.hostname, b.path) != (a.hostname, a.path):
        raise SystemExit("Unexpected Tencent URL: %s" % signed)
    return signed


def download(url, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["curl", "-fSL", "--retry", "2", "-C", "-", "-e", "https://im.qq.com/", "-o", str(dest), url]
    subprocess.run(cmd, check=True)


def find_7z():
    for name in ("7z", "7zz"):
        p = shutil.which(name)
        if p:
            return p
    raise SystemExit("7z (7-Zip) is required to extract the Tencent installer")


def main():
    ap = argparse.ArgumentParser()
    home = pathlib.Path.home()
    ap.add_argument("--dest", default=str(home / ".local/share/linuxqq-wayland-fix/remote"))
    ap.add_argument("--cache", default=str(home / ".cache/linuxqq-wayland-fix/qq-windows-installer.exe"))
    ap.add_argument("--installer", help="already downloaded official Windows QQ installer")
    ap.add_argument("--manifest-url", default=MANIFEST_URL)
    ap.add_argument("--keep-installer", action="store_true")
    args = ap.parse_args()

    dest = pathlib.Path(args.dest).expanduser()
    installer = pathlib.Path(args.installer).expanduser() if args.installer else pathlib.Path(args.cache).expanduser()
    if not installer.exists():
        url = signed_installer_url(args.manifest_url)
        print("下载腾讯官方 Windows QQ 安装包…")
        download(url, installer)
    print("安装包:", installer, installer.stat().st_size, "字节")

    seven = find_7z()
    with tempfile.TemporaryDirectory(prefix="qqra-extract-") as td:
        out = pathlib.Path(td)
        cmd = [seven, "x", "-y", "-o" + str(out), str(installer),
               "-ir!qremoting_sdk.dll", "-ir!qremoting_bugly", "-ir!package.json"]
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)
        dlls = sorted(out.rglob("qremoting_sdk.dll"))
        if not dlls:
            raise SystemExit("安装包里没有找到 qremoting_sdk.dll")
        src = dlls[-1]
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest / "qremoting_sdk.dll")
        bugly = src.parent / "qremoting_bugly"
        if bugly.is_dir():
            dst_b = dest / "qremoting_bugly"
            if dst_b.exists():
                shutil.rmtree(dst_b)
            shutil.copytree(bugly, dst_b)
        print("已安装:", dest / "qremoting_sdk.dll", (dest / "qremoting_sdk.dll").stat().st_size, "字节")
        if bugly.is_dir():
            print("依赖目录:", dest / "qremoting_bugly")

    if not args.keep_installer and not args.installer:
        try:
            installer.unlink()
        except OSError:
            pass


if __name__ == "__main__":
    main()
