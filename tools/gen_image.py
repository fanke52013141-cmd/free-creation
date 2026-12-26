#!/usr/bin/env python3
"""Pure-stdlib text-to-image CLI for https://api.999555999.com/v1.

Key facts encoded directly (zero external dependencies):
- Auth: Bearer token read strictly from environment variable ``OPENAI_API_KEY``.
- Models: gpt-image-2, gpt-image-2.5, gpt-image-2.5-flare,
  gpt-image-2.5-sunburst, gpt-image-2.6 (default: gpt-image-2.6).
- Endpoint: POST {base_url}/images/generations with body {model, prompt, n, size}.
  Prefer data[].b64_json; a URL-only response uses anonymous, public HTTPS retrieval. Never calls chat/completions.
- Request sizes: 1024x1024 (previously observed 1254x1254) and 1536x1024
  (previously observed 1448x1086). The actual PNG dimensions may vary.
  Preserve the original validated PNG and report its measured dimensions.
  2048 is rejected upfront (upstream rejects it with a misleading content_policy_violation).
- Reliability: HTTP timeout >= 300s (default 360s), 2 disconnect retries (3 attempts),
  batch concurrency capped at <= 2.
- Outputs: outputs/<YYYYMMDD-HHMMSS>-<slug>.png + matching .json (prompt / revised_prompt / usage).
- Security: OPENAI_API_KEY is scrubbed from all logs, errors, and output artifacts.
"""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import errno
import http.client
import math
import uuid
import zlib
import json
import os
from pathlib import Path
import re
import ssl
import struct
import sys
import time
from typing import Any, Sequence
import urllib.error
import urllib.request
from urllib.parse import unquote
from relay_png_download import DownloadError, download_png

DEFAULT_BASE_URL = "https://api.999555999.com/v1"
ALLOWED_MODELS = (
    "gpt-image-2",
    "gpt-image-2.5",
    "gpt-image-2.5-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.6",
)
DEFAULT_MODEL = "gpt-image-2.6"
SUPPORTED_SIZES = ("1024x1024", "1536x1024")
DEFAULT_SIZE = "1536x1024"
MIN_TIMEOUT_SEC = 300.0
DEFAULT_TIMEOUT_SEC = 360.0
DEFAULT_RETRIES = 2
MAX_CONCURRENCY = 2
DEFAULT_OUTPUT_DIR = Path("outputs")

_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MAX_RESPONSE_BYTES = 96 * 1024 * 1024
MAX_RESULT_PNG_BYTES = 64 * 1024 * 1024
MIN_RESULT_AXIS = 512
MAX_RESULT_AXIS = 8192
MAX_RESULT_PIXELS = 32_000_000
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._\-]{8,}", re.IGNORECASE)
_SK_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9._\-]{12,}\b")


class ImageGenError(RuntimeError):
    """Sanitized runtime error that never leaks credentials."""


def redact_secrets(text: str, api_key: str = "") -> str:
    """Scrub exact API key and Bearer/sk- patterns from any log or error text."""
    result = str(text or "")
    if api_key:
        result = result.replace(api_key, "[REDACTED]")
    result = _BEARER_RE.sub(r"\1[REDACTED]", result)
    result = _SK_KEY_RE.sub("[REDACTED]", result)
    return result


def normalize_size(size: str) -> str:
    raw = (
        str(size or DEFAULT_SIZE)
        .strip()
        .replace("\u00d7", "x")
        .replace("\uff38", "x")
        .replace("X", "x")
        .replace("*", "x")
        .replace(" ", "")
    )
    if "2048" in raw:
        raise ValueError(
            f"Unsupported size '{raw}': 2048 is rejected by this endpoint "
            "(upstream returns a misleading content_policy_violation). "
            f"Use one of: {', '.join(SUPPORTED_SIZES)}."
        )
    if raw not in SUPPORTED_SIZES:
        raise ValueError(
            f"Unsupported size '{raw}'. Supported sizes: {', '.join(SUPPORTED_SIZES)}."
        )
    return raw


def validate_model(model: str) -> str:
    value = str(model or DEFAULT_MODEL).strip()
    if value not in ALLOWED_MODELS:
        raise ValueError(
            f"Unsupported model '{value}'. Allowed models: {', '.join(ALLOWED_MODELS)}."
        )
    return value


def validate_timeout(timeout: float) -> float:
    value = float(timeout)
    if not math.isfinite(value) or value < MIN_TIMEOUT_SEC:
        raise ValueError(
            f"HTTP timeout must be >= {int(MIN_TIMEOUT_SEC)}s (single image takes 60-120s); got {value}s."
        )
    return value


def validate_concurrency(concurrency: int) -> int:
    value = int(concurrency)
    if value < 1 or value > MAX_CONCURRENCY:
        raise ValueError(
            f"Concurrency must be between 1 and {MAX_CONCURRENCY}; got {value}."
        )
    return value


def slugify(text: str, fallback: str = "image", max_len: int = 40) -> str:
    ascii_part = re.sub(r"[^a-zA-Z0-9]+", "-", str(text or "")).strip("-").lower()
    if ascii_part:
        return ascii_part[:max_len].strip("-") or fallback
    # Keep short safe CJK/alnum slug if prompt is Chinese-only and --slug wasn't given
    safe = re.sub(r"[^\w\u4e00-\u9fff]+", "-", str(text or "")).strip("-")
    return (safe[:20].strip("-") or fallback)


def read_png_dimensions(png_bytes: bytes) -> tuple[int, int] | None:
    if len(png_bytes) < 33 or png_bytes[:8] != _PNG_SIGNATURE:
        return None
    if png_bytes[8:16] != b"\x00\x00\x00\x0dIHDR":
        return None
    width, height = struct.unpack(">II", png_bytes[16:24])
    return int(width), int(height)


def _safe_result_dimensions(dims: tuple[int, int]) -> bool:
    width, height = dims
    return (MIN_RESULT_AXIS <= width <= MAX_RESULT_AXIS
            and MIN_RESULT_AXIS <= height <= MAX_RESULT_AXIS
            and width * height <= MAX_RESULT_PIXELS)


def _url_contains_key(value: str, api_key: str) -> bool:
    # Treat ambiguous over-encoded input as invalid instead of forwarding credentials.
    for _ in range(5):
        if api_key in value:
            return True
        decoded = unquote(value)
        if decoded == value:
            return False
        value = decoded
    return True


def _png_pixels_complete(compressed, width, height, depth, color, interlace):
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
    valid = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
    if not width or not height or depth not in valid.get(color, ()) or interlace not in (0, 1):
        return False
    passes = ((0, 0, 1, 1),) if not interlace else (
        (0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
        (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2))
    layouts = []
    for x, y, dx, dy in passes:
        cols = max(0, (width - x + dx - 1) // dx)
        rows = max(0, (height - y + dy - 1) // dy)
        if cols and rows:
            layouts.append((rows, 1 + (cols * channels[color] * depth + 7) // 8))
    expected = sum(rows * stride for rows, stride in layouts)
    if not 0 < expected <= 32 * 1024 * 1024:
        return False
    try:
        decoder = zlib.decompressobj()
        pixels = decoder.decompress(compressed, expected + 1)
    except zlib.error:
        return False
    if len(pixels) != expected or not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
        return False
    start = 0
    for rows, stride in layouts:
        end = start + rows * stride
        if any(mode > 4 for mode in pixels[start:end:stride]):
            return False
        start = end
    return True


def _has_complete_png(png: bytes) -> bool:
    """Do not mistake dimensions in a truncated/corrupt response for an image."""
    if len(png) > MAX_RESULT_PNG_BYTES:
        return False
    dims = read_png_dimensions(png)
    if dims is None or not _safe_result_dimensions(dims):
        return False
    offset, saw_data, first = len(_PNG_SIGNATURE), False, True
    idat = bytearray()
    palette = ended_data = False
    while offset + 12 <= len(png):
        length, = struct.unpack_from(">I", png, offset)
        kind = png[offset+4:offset+8]
        end = offset + 12 + length
        if end > len(png) or (first and (kind != b"IHDR" or length != 13)):
            return False
        chunk = memoryview(png)[offset+4:end-4]
        expected_crc, = struct.unpack_from(">I", png, end-4)
        if zlib.crc32(chunk) != expected_crc:
            return False
        if kind == b"IHDR":
            if not first:
                return False
            width, height, depth, color, compression, filtering, interlace = struct.unpack_from(">IIBBBBB", png, offset + 8)
            if compression or filtering:
                return False
        elif kind == b"PLTE":
            if saw_data or palette or not 0 < length <= 768 or length % 3:
                return False
            palette = True
        elif kind == b"IDAT":
            if ended_data or (color == 3 and not palette):
                return False
            idat.extend(chunk[4:])
            saw_data = True
        elif kind == b"IEND":
            return (length == 0 and saw_data and end == len(png)
                    and _png_pixels_complete(idat, width, height, depth, color, interlace))
        else:
            if kind[0] & 32 == 0:  # unknown critical PNG chunk
                return False
            ended_data |= saw_data
        first = False
        offset = end
    return False


def _is_disconnect_error(exc: BaseException) -> bool:
    if isinstance(exc, urllib.error.URLError):
        return isinstance(exc.reason, BaseException) and _is_disconnect_error(exc.reason)
    return isinstance(exc, (http.client.RemoteDisconnected, http.client.IncompleteRead,
                             ConnectionResetError, ConnectionAbortedError, BrokenPipeError, ssl.SSLEOFError)) or (
        isinstance(exc, OSError) and exc.errno in (errno.EPIPE, errno.ECONNRESET, errno.ECONNABORTED)
    )


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _post_json(
    url: str,
    payload: dict[str, Any],
    *,
    api_key: str,
    timeout: float,
    use_env_proxy: bool = False,
) -> dict[str, Any]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url=url,
        data=data,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
    )
    url_opener = urllib.request.build_opener(_NoRedirect())
    with url_opener.open(req, timeout=timeout) as resp:
        raw_bytes = resp.read(MAX_RESPONSE_BYTES + 1)
        expected = resp.headers.get("Content-Length")
        if len(raw_bytes) > MAX_RESPONSE_BYTES:
            raise ImageGenError("Oversized image response.")
        if expected and expected.isdigit() and int(expected) != len(raw_bytes):
            raise http.client.IncompleteRead(b"")
    try:
        parsed = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ImageGenError(
            redact_secrets(f"Invalid JSON response from image endpoint: {exc}", api_key)
        ) from exc
    if not isinstance(parsed, dict):
        raise ImageGenError("Image endpoint returned non-object JSON payload.")
    return parsed


def request_image_generation(
    *,
    prompt: str,
    api_key: str,
    base_url: str = DEFAULT_BASE_URL,
    model: str = DEFAULT_MODEL,
    size: str = DEFAULT_SIZE,
    n: int = 1,
    timeout: float = DEFAULT_TIMEOUT_SEC,
    retries: int = DEFAULT_RETRIES,
    backoff_base_sec: float = 3.0,
    opener: Any = None,
) -> tuple[dict[str, Any], int, float]:
    """POST /v1/images/generations with bounded disconnect retries."""
    if not str(prompt or "").strip():
        raise ValueError("Prompt must not be empty.")
    if not str(api_key or "").strip():
        raise ValueError("Missing OPENAI_API_KEY environment variable.")
    clean_model = validate_model(model)
    clean_size = normalize_size(size)
    clean_timeout = validate_timeout(timeout)
    if int(n) < 1 or not 0 <= int(retries) <= 2:
        raise ValueError("n must be positive; disconnect retries must be 0..2.")
    if base_url.rstrip("/") != DEFAULT_BASE_URL:
        raise ValueError("This adapter accepts only its configured image origin.")
    if api_key in prompt or _SK_KEY_RE.search(prompt) or _BEARER_RE.search(prompt):
        raise ValueError("Do not include credentials in image prompts.")
    clean_n = int(n)
    max_attempts = int(retries) + 1
    endpoint = f"{str(base_url or DEFAULT_BASE_URL).rstrip('/')}/images/generations"
    payload = {
        "model": clean_model,
        "prompt": str(prompt).strip(),
        "n": clean_n,
        "size": clean_size,
    }

    post_fn = opener if callable(opener) else _post_json
    started = time.monotonic()
    last_error: str = ""

    for attempt in range(1, max_attempts + 1):
        try:
            response = post_fn(endpoint, payload, api_key=api_key, timeout=clean_timeout)
            elapsed = round(time.monotonic() - started, 2)
            return response, attempt, elapsed
        except urllib.error.HTTPError as exc:
            exc.close()
            raise ImageGenError(f"Image service returned HTTP {exc.code}; not retried.") from None
        except Exception as exc:
            if isinstance(exc, ImageGenError):
                raise
            last_error = type(exc).__name__
            if _is_disconnect_error(exc) and attempt < max_attempts:
                delay = backoff_base_sec * attempt
                print(
                    f"[retry {attempt}/{retries}] connection error ({last_error}); retrying in {delay:.1f}s...",
                    file=sys.stderr,
                    flush=True,
                )
                time.sleep(delay)
                continue
            raise ImageGenError(f"Request failed after {attempt} attempt(s): {last_error}") from None

    raise ImageGenError(f"Request failed: {last_error}")


def generate_and_save(
    *,
    prompt: str,
    api_key: str,
    slug: str | None = None,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    base_url: str = DEFAULT_BASE_URL,
    model: str = DEFAULT_MODEL,
    size: str = DEFAULT_SIZE,
    n: int = 1,
    timeout: float = DEFAULT_TIMEOUT_SEC,
    retries: int = DEFAULT_RETRIES,
    backoff_base_sec: float = 3.0,
    opener: Any = None,
) -> list[dict[str, Any]]:
    """Generate image(s) and save outputs/<timestamp>-<slug>.png + .json."""
    clean_model = validate_model(model)
    clean_size = normalize_size(size)
    response, attempts, elapsed_sec = request_image_generation(
        prompt=prompt,
        api_key=api_key,
        base_url=base_url,
        model=clean_model,
        size=clean_size,
        n=n,
        timeout=timeout,
        retries=retries,
        backoff_base_sec=backoff_base_sec,
        opener=opener,
    )

    items = response.get("data")
    if not isinstance(items, list) or len(items) != int(n):
        raise ImageGenError("Image response count does not match request.")

    out_root = Path(output_dir)
    out_root.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    clean_slug = slugify(redact_secrets(slug or prompt, api_key))
    def clean_response(value):
        if isinstance(value, dict):
            return {clean_response(str(k)): clean_response(v) for k, v in value.items()}
        if isinstance(value, list):
            return [clean_response(v) for v in value]
        if isinstance(value, str):
            return re.sub(r"https?://[^\s\"<>]+", "[URL REDACTED]", redact_secrets(value, api_key), flags=re.I)
        return value

    usage = clean_response(response.get("usage")) if isinstance(response.get("usage"), dict) else None
    results: list[dict[str, Any]] = []

    for idx, entry in enumerate(items):
        if not isinstance(entry, dict):
            raise ImageGenError(f"Invalid item at data[{idx}].")
        b64_payload = entry.get("b64_json")
        returned_url = entry.get("url")
        if isinstance(b64_payload, str) and b64_payload:
            if len(b64_payload) > ((MAX_RESULT_PNG_BYTES + 2) // 3) * 4:
                raise ImageGenError("PNG exceeds its size limit.")
            try:
                png_bytes = base64.b64decode(b64_payload, validate=True)
            except (ValueError, TypeError):
                raise ImageGenError(f"Invalid b64_json at data[{idx}].") from None
        elif b64_payload not in (None, "") or not isinstance(returned_url, str) or not returned_url:
            raise ImageGenError(f"No valid image result at data[{idx}].")
        else:
            if _url_contains_key(returned_url, api_key):
                raise ImageGenError("Image download URL contained a credential; not requested.")
            try:
                png_bytes = download_png(returned_url)
            except DownloadError as exc:
                raise ImageGenError(str(exc)) from None
        if len(png_bytes) > MAX_RESULT_PNG_BYTES:
            raise ImageGenError("PNG exceeds its size limit.")
        if isinstance(returned_url, str) and returned_url and returned_url.encode() in png_bytes:
            raise ImageGenError("Image metadata contains a private download URL.")
        dims = read_png_dimensions(png_bytes)
        if dims is None:
            raise ImageGenError("Image result is not a valid PNG header.")
        if not _safe_result_dimensions(dims):
            raise ImageGenError(f"Unsafe PNG dimensions: {dims[0]}x{dims[1]}; "
                                f"each axis must be {MIN_RESULT_AXIS}..{MAX_RESULT_AXIS}, "
                                f"total pixels at most {MAX_RESULT_PIXELS}.")
        if api_key.encode() in png_bytes or not _has_complete_png(png_bytes):
            raise ImageGenError("PNG failed artifact integrity check.")
        suffix = "" if len(items) == 1 else f"-{idx + 1}"
        stem = f"{ts}-{uuid.uuid4().hex[:8]}-{clean_slug}{suffix}"
        png_path = out_root / f"{stem}.png"
        json_path = out_root / f"{stem}.json"
        # Avoid collision if called twice within the same second
        dedupe = 1
        while png_path.exists() or json_path.exists():
            dedupe += 1
            stem = f"{ts}-{clean_slug}{suffix}-{dedupe}"
            png_path = out_root / f"{stem}.png"
            json_path = out_root / f"{stem}.json"


        meta: dict[str, Any] = {
            "prompt": str(prompt).strip(),
            "revised_prompt": clean_response(entry.get("revised_prompt")),
            "usage": usage,
            "model": clean_model,
            "requested_size": clean_size,
            "actual_size": {"width": dims[0], "height": dims[1]} if dims else None,
            "bytes": len(png_bytes),
            "attempts": attempts,
            "elapsed_sec": elapsed_sec,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "image_file": png_path.name,
        }
        # Belt-and-suspenders scrub so credentials can never enter metadata JSON
        meta_text = redact_secrets(
            json.dumps(meta, ensure_ascii=False, indent=2) + "\n", api_key
        )
        # Publish the pair only after both files are prepared. Filenames are execution-unique.
        part_png, part_json = png_path.with_suffix(".png.part"), json_path.with_suffix(".json.part")
        try:
            part_png.write_bytes(png_bytes)
            part_json.write_text(meta_text, encoding="utf-8")
            part_json.replace(json_path)
            part_png.replace(png_path)
        except BaseException:
            json_path.unlink(missing_ok=True)
            raise
        finally:
            part_png.unlink(missing_ok=True)
            part_json.unlink(missing_ok=True)

        results.append(
            {
                "png_path": str(png_path),
                "json_path": str(json_path),
                "width": dims[0] if dims else None,
                "height": dims[1] if dims else None,
                "bytes": len(png_bytes),
                "attempts": attempts,
                "elapsed_sec": elapsed_sec,
                "usage": usage,
            }
        )

    return results


def generate_batch(
    jobs: Sequence[dict[str, Any]],
    *,
    api_key: str,
    concurrency: int = MAX_CONCURRENCY,
    **shared_kwargs: Any,
) -> list[dict[str, Any]]:
    """Run multiple prompt jobs with strict concurrency <= 2."""
    for job in jobs:
        if not isinstance(job, dict) or not set(job) <= {"prompt", "slug", "size", "model", "n"} or not isinstance(job.get("prompt"), str) or not job["prompt"].strip():
            raise ValueError("Invalid batch job: expected prompt and optional slug, size, model, n.")
        validate_model(job.get("model") or shared_kwargs.get("model") or DEFAULT_MODEL)
        normalize_size(job.get("size") or shared_kwargs.get("size") or DEFAULT_SIZE)
    workers = validate_concurrency(concurrency)
    if len(jobs) <= 1 or workers == 1:
        out: list[dict[str, Any]] = []
        for job in jobs:
            out.extend(
                generate_and_save(
                    prompt=job["prompt"],
                    slug=job.get("slug"),
                    api_key=api_key,
                    **{**shared_kwargs, **{k: v for k, v in job.items() if k not in ("prompt", "slug")}},
                )
            )
        return out

    ordered: dict[int, list[dict[str, Any]]] = {}
    with ThreadPoolExecutor(max_workers=workers) as pool:
        future_map = {
            pool.submit(
                generate_and_save,
                prompt=job["prompt"],
                slug=job.get("slug"),
                api_key=api_key,
                **{**shared_kwargs, **{k: v for k, v in job.items() if k not in ("prompt", "slug")}},
            ): idx
            for idx, job in enumerate(jobs)
        }
        for fut in as_completed(future_map):
            ordered[future_map[fut]] = fut.result()

    merged: list[dict[str, Any]] = []
    for idx in range(len(jobs)):
        merged.extend(ordered.get(idx, []))
    return merged


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate PNG images via POST /v1/images/generations (pure stdlib)."
    )
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("prompt", nargs="?", help="Image generation prompt.")
    group.add_argument(
        "--prompts-file",
        type=Path,
        help="JSON file containing a list of {prompt, slug?, size?, model?} jobs.",
    )
    parser.add_argument(
        "--model",
        default=DEFAULT_MODEL,
        choices=ALLOWED_MODELS,
        help=f"Image model (default: {DEFAULT_MODEL}).",
    )
    parser.add_argument(
        "--size",
        default=DEFAULT_SIZE,
        help=f"Requested size: {', '.join(SUPPORTED_SIZES)} (default: {DEFAULT_SIZE}; 2048 rejected).",
    )
    parser.add_argument("--n", type=int, default=1, help="Number of images per prompt (default: 1).")
    parser.add_argument("--slug", default="", help="Optional output filename slug.")
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_OUTPUT_DIR,
        help="Output directory (default: outputs).",
    )
    parser.add_argument(
        "--base-url",
        default=DEFAULT_BASE_URL,
        help=f"API base URL (default: {DEFAULT_BASE_URL}).",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_SEC,
        help=f"HTTP timeout in seconds, must be >= {int(MIN_TIMEOUT_SEC)} (default: {int(DEFAULT_TIMEOUT_SEC)}).",
    )
    parser.add_argument(
        "--retries",
        type=int,
        default=DEFAULT_RETRIES,
        help=f"Disconnect-only retry count (default: {DEFAULT_RETRIES}).",
    )
    parser.add_argument(
        "--concurrency",
        type=int,
        default=MAX_CONCURRENCY,
        help=f"Batch concurrency, 1..{MAX_CONCURRENCY} (default: {MAX_CONCURRENCY}).",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        print("Error: OPENAI_API_KEY environment variable is required.", file=sys.stderr)
        return 2

    try:
        validate_model(args.model)
        normalize_size(args.size)
        validate_timeout(args.timeout)
        validate_concurrency(args.concurrency)

        if args.prompts_file:
            raw_jobs = json.loads(args.prompts_file.read_text(encoding="utf-8-sig"))
            if not isinstance(raw_jobs, list) or not raw_jobs:
                raise ValueError("--prompts-file must contain a non-empty JSON array.")
            results = generate_batch(
                raw_jobs,
                api_key=api_key,
                concurrency=args.concurrency,
                output_dir=args.output_dir,
                base_url=args.base_url,
                model=args.model,
                size=args.size,
                n=args.n,
                timeout=args.timeout,
                retries=args.retries,
            )
        else:
            results = generate_and_save(
                prompt=args.prompt,
                slug=args.slug or None,
                api_key=api_key,
                output_dir=args.output_dir,
                base_url=args.base_url,
                model=args.model,
                size=args.size,
                n=args.n,
                timeout=args.timeout,
                retries=args.retries,
            )
    except Exception as exc:
        print(f"Error: {redact_secrets(str(exc), api_key)}", file=sys.stderr)
        return 1

    for item in results:
        dim_str = (
            f"{item['width']}x{item['height']}"
            if item.get("width") and item.get("height")
            else "unknown"
        )
        print(
            json.dumps(
                {
                    "png": item["png_path"],
                    "json": item["json_path"],
                    "size": dim_str,
                    "bytes": item["bytes"],
                    "attempts": item["attempts"],
                    "elapsed_sec": item["elapsed_sec"],
                    "usage": json.loads(redact_secrets(json.dumps(item["usage"]), api_key)),
                },
                ensure_ascii=False,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
