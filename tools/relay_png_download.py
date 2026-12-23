"""Anonymous retrieval of a generated PNG. No credentials or redirects; proxy mode requires explicit opt-in."""
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import time
from urllib.parse import urlsplit, urlencode
from urllib.request import getproxies

MAX_PNG_BYTES = 32 * 1024 * 1024
DOWNLOAD_SECONDS = 90
RESOLVER_SECONDS = 30


class DownloadError(ValueError):
    """Messages must never include the URL, query, response body or request headers."""


def _target(url):
    if not isinstance(url, str) or len(url) > 8192 or not url.isascii() or any(
        ord(c) <= 32 or ord(c) == 127 or c == '\\' for c in url
    ):
        raise DownloadError("Invalid image download URL.")
    try:
        p = urlsplit(url)
        host, port = p.hostname or "", p.port
    except ValueError:
        raise DownloadError("Invalid image download URL.") from None
    if (p.scheme != "https" or p.username is not None or p.password is not None
            or '#' in url or port not in (None, 443)
            or not re.fullmatch(r"[a-z0-9.-]{1,253}", host)
            or '.' not in host or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                                      for label in host.split('.'))):
        raise DownloadError("Only public HTTPS image downloads on port 443 are supported.")
    return host, (p.path or "/") + ("?" + p.query if p.query else "")


def _public_ips(host):
    try:
        # Connect IPv4 exclusively. Never delegate resolution to a proxy or connection pool.
        records = socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)
        ips = list(dict.fromkeys(ipaddress.IPv4Address(r[4][0]) for r in records))
    except (OSError, ValueError):
        raise DownloadError("Cannot resolve the image host to a public IPv4 address.") from None
    return _checked_public_ipv4(ips)


def _checked_public_ipv4(ips):
    if not ips or any(not ip.is_global or ip.is_multicast or ip.is_reserved or
                      ip in ipaddress.ip_network("192.0.0.0/24") or
                      ip in ipaddress.ip_network("192.88.99.0/24") or
                      str(ip) == "168.63.129.16" for ip in ips):
        raise DownloadError("Image host is not a public IPv4 destination.")
    return [str(ip) for ip in ips]


class _PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, ip, timeout):
        super().__init__(host, 443, timeout=timeout, context=ssl.create_default_context())
        self._address = ip

    def connect(self):
        raw = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            raw.settimeout(self.timeout)
            raw.connect((self._address, 443))
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


def _proxy_settings():
    # A proxy is a local operator trust decision, never flow input. Reject credentials.
    try:
        p = urlsplit(getproxies().get("https", ""))
        if (p.scheme != "http" or not p.hostname or p.username is not None or p.password is not None or
                p.path not in ("", "/") or p.query or p.fragment or
                any(ord(c) <= 32 or ord(c) >= 127 for c in p.netloc)):
            raise ValueError
        return p.hostname, p.port or 80
    except ValueError:
        raise DownloadError("Explicit proxy mode requires a configured HTTP CONNECT proxy without credentials.") from None


class _TunnelHTTPS(http.client.HTTPSConnection):
    """CONNECT targets a fixed resolver or an approved *numeric* IPv4. TLS verifies host."""
    def __init__(self, host, target, proxy, timeout):
        super().__init__(host, 443, timeout=timeout, context=ssl.create_default_context())
        self._target, self._proxy = target, proxy

    def connect(self):
        tunnel = http.client.HTTPConnection(*self._proxy, timeout=self.timeout)
        try:
            tunnel.set_tunnel(self._target, 443)
            tunnel.connect()
            self.sock = self._context.wrap_socket(tunnel.sock, server_hostname=self.host)
        finally:
            tunnel.close()


def _proxy_public_ips(host, proxy):
    # Fixed resolver only sees a DNS name, never the object path, token, query or prompt.
    if host.endswith((".internal", ".local", ".localhost", ".home.arpa", ".onion")):
        raise DownloadError("Image host is not public.")
    try:
        literal = ipaddress.IPv4Address(host)
    except ValueError:
        literal = None
    if literal is not None:
        return _checked_public_ipv4([literal])
    conn = _TunnelHTTPS("dns.google", "dns.google", proxy, RESOLVER_SECONDS)
    try:
        conn.request("GET", "/resolve?" + urlencode({"name":host, "type":"A"}),
                     headers={"Accept":"application/dns-json", "Accept-Encoding":"identity"})
        with conn.getresponse() as resp:
            if resp.status != 200 or resp.getheader("Content-Encoding", "identity").lower() != "identity":
                raise DownloadError("Public DNS lookup failed.")
            data = resp.read(32769)
            if len(data) > 32768:
                raise DownloadError("Public DNS response exceeds size limit.")
        result = json.loads(data)
        if (not isinstance(result, dict) or result.get("Status") != 0 or result.get("TC") or
                not any(q.get("type") == 1 and str(q.get("name", "")).lower().rstrip(".") == host
                        for q in result.get("Question", []))):
            raise DownloadError("Public DNS lookup did not validate the image hostname.")
        records = result.get("Answer", [])
        ips = [ipaddress.IPv4Address(r["data"]) for r in records if r.get("type") == 1]
        return _checked_public_ipv4(list(dict.fromkeys(ips)))
    except DownloadError:
        raise
    except (OSError, TypeError, ValueError, KeyError, AttributeError, http.client.HTTPException):
        raise DownloadError("Unable to obtain a validated public DNS answer.") from None
    finally:
        conn.close()


def download_png(url):
    host, resource = _target(url)
    deadline = time.monotonic() + DOWNLOAD_SECONDS
    proxy = _proxy_settings() if os.environ.get("FREE_CREATION_IMAGE_PINNED_PROXY") == "1" else None
    candidates = _proxy_public_ips(host, proxy) if proxy else _public_ips(host)
    conn = None
    try:
        # Select the already validated address, retaining the URL hostname for TLS/Host.
        # This helper has no key parameter and never follows HTTP redirects.
        conn = (_TunnelHTTPS(host, candidates[0], proxy, DOWNLOAD_SECONDS) if proxy
                else _PinnedHTTPS(host, candidates[0], DOWNLOAD_SECONDS))
        conn.request("GET", resource, headers={"Accept": "image/png", "Accept-Encoding": "identity"})
        with conn.getresponse() as resp:
            if resp.status != 200:
                raise DownloadError(f"Image download failed (HTTP {int(resp.status)}); generation was not replayed.")
            if resp.getheader("Content-Encoding", "identity").lower() != "identity":
                raise DownloadError("Unsupported image download encoding.")
            advertised = resp.getheader("Content-Length")
            size = None
            if advertised is not None:
                if not re.fullmatch(r"[0-9]{1,10}", advertised):
                    raise DownloadError("Invalid image download length.")
                size = int(advertised)
                if not 1 <= size <= MAX_PNG_BYTES:
                    raise DownloadError("Image download is empty or exceeds its size limit.")
            data = bytearray()
            while len(data) <= MAX_PNG_BYTES:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise DownloadError("Image download deadline exceeded.")
                if conn.sock is not None:
                    conn.sock.settimeout(remaining)
                block = resp.read1(min(65536, MAX_PNG_BYTES - len(data) + 1))
                if not block:
                    break
                data.extend(block)
            if not data or len(data) > MAX_PNG_BYTES or (size is not None and len(data) != size):
                raise DownloadError("Invalid or incomplete image download.")
            return bytes(data)
    except DownloadError:
        raise
    except (OSError, ValueError, http.client.HTTPException):
        raise DownloadError("Image download failed; generation was not replayed.") from None
    finally:
        if conn is not None:
            conn.close()
