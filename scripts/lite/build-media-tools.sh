#!/usr/bin/env bash
# Corresponding source & build recipe travel WITH the two generated executables.
set -euo pipefail
export LC_ALL=C
root=$(pwd -P)
dest="$root/.lite-tools"
case "$(uname -s):$(uname -m)" in
  Darwin:arm64) win=0; suffix=; cpus=$(sysctl -n hw.ncpu) ;;
  MINGW*:x86_64|MSYS*:x86_64) win=1; suffix=.exe; cpus=$(nproc);;
  *) echo 'Native Windows x64 (MSYS2 MINGW64) or Apple Silicon runner required' >&2; exit 1 ;;
esac
((cpus <= 6)) || cpus=6
mkdir -p "$dest/bin" "$dest/sources"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
hashcheck() {
  local got
  if command -v sha256sum >/dev/null; then got=$(sha256sum "$1"); else got=$(shasum -a 256 "$1"); fi
  [[ "${got%% *}" == "$2" ]] || { echo "Invalid source checksum: $1" >&2; exit 1; }
}
fetch() {
  local name=$1 url=$2 digest=$3
  if [[ ! -f "$dest/sources/$name" ]]; then
    curl --proto '=https' --tlsv1.2 --fail --location --silent --show-error --retry 3 --max-time 300 "$url" --output "$dest/sources/$name.part"
    hashcheck "$dest/sources/$name.part" "$digest"; mv "$dest/sources/$name.part" "$dest/sources/$name"
  fi
  hashcheck "$dest/sources/$name" "$digest"
  printf '%s  %s\n' "$digest" "$name" >> "$tmp/source-checksums.txt"
}
ff=ffmpeg-8.1.4
x264=31e19f92f00c7003fa115047ce50978bc98c3a0d
fetch "$ff.tar.xz" "https://ffmpeg.org/releases/$ff.tar.xz" 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
fetch "x264-$x264.tar.gz" "https://codeload.github.com/mirror/x264/tar.gz/$x264" d053c9d86988d6bc78237ca5205865c5ddf99c98ef4cd9927eec8f6d388f6dd9
fetch "zlib-1.3.2.tar.gz" "https://codeload.github.com/madler/zlib/tar.gz/refs/tags/v1.3.2" b99a0b86c0ba9360ec7e78c4f1e43b1cbdf1e6936c8fa0f6835c0cd694a495a1
cp "$tmp/source-checksums.txt" "$dest/sources/SOURCES.sha256"
cp scripts/lite/build-media-tools.sh "$dest/sources/"
mkdir -p "$tmp/x264" "$tmp/ffmpeg" "$tmp/zlib" "$tmp/install/include" "$tmp/install/lib"
tar xf "$dest/sources/zlib-1.3.2.tar.gz" -C "$tmp/zlib" --strip-components=1
cp "$tmp/zlib/LICENSE" "$dest/sources/zlib-LICENSE.txt"
tar xf "$dest/sources/x264-$x264.tar.gz" -C "$tmp/x264" --strip-components=1
tar xf "$dest/sources/$ff.tar.xz" -C "$tmp/ffmpeg" --strip-components=1
cp "$tmp/x264/COPYING" "$dest/sources/x264-COPYING.txt"
cp "$tmp/ffmpeg/COPYING.GPLv2" "$dest/sources/FFmpeg-COPYING.GPLv2.txt"
cp "$tmp/ffmpeg/LICENSE.md" "$dest/sources/FFmpeg-LICENSE.md"
extra=(--disable-network); extra264=(--disable-opencl); ldflags="-L$tmp/install/lib"
if ((win)); then
  # Static libgcc/pthreads/x264; runtime must never require the build machine's MSYS or MinGW libraries.
  extra+=(--target-os=mingw32 --arch=x86_64 --disable-pthreads --enable-w32threads)
  ldflags="$ldflags -static"
  extra264+=(--host=x86_64-w64-mingw32 --extra-ldflags=-static)
fi
(
  cd "$tmp/zlib"
  if ((win)); then
    make -j"$cpus" -f win32/Makefile.gcc libz.a
    cp libz.a "$tmp/install/lib/"; cp zlib.h zconf.h "$tmp/install/include/"
  else
    ./configure --static --prefix="$tmp/install"
    make -j"$cpus" libz.a
    cp libz.a "$tmp/install/lib/"; cp zlib.h zconf.h "$tmp/install/include/"
  fi
)
(
  cd "$tmp/x264"
  ./configure --prefix="$tmp/install" --enable-static --disable-cli "${extra264[@]}"
  make -j"$cpus"; make install-lib-static
)
(
  cd "$tmp/ffmpeg"
  PKG_CONFIG_PATH="$tmp/install/lib/pkgconfig" ./configure --prefix="$tmp/install" --pkg-config-flags=--static \
    --enable-static --disable-shared --disable-debug --disable-doc --disable-ffplay --disable-autodetect \
    --enable-gpl --enable-libx264 --enable-zlib --extra-cflags="-I$tmp/install/include" --extra-ldflags="$ldflags" "${extra[@]}"
  make -j"$cpus" "ffmpeg$suffix" "ffprobe$suffix"
  for t in ffmpeg ffprobe; do cp "$t$suffix" "$dest/bin/$t$suffix"; done
)
for t in ffmpeg ffprobe; do
  f="$dest/bin/$t$suffix"; chmod +x "$f"
  "$f" -version > "$tmp/version"
  grep -F "$t version 8.1.4" "$tmp/version" > /dev/null
  if ((win)); then
    objdump -p "$f" > "$tmp/imports"
    if grep -Ei 'DLL Name:.*(msys-|cygwin|libgcc|libstdc|winpthread|zlib[0-9]*\.dll|libx264|avcodec|avformat|avutil|swresample|swscale)' "$tmp/imports"; then exit 1; fi
  else
    lipo -verify_arch arm64 "$f"
    otool -L "$f" | tail -n +2 | awk '{print $1}' > "$tmp/imports"
    if grep -Ev '^(/usr/lib/|/System/Library/)' "$tmp/imports"; then exit 1; fi
  fi
done
"$dest/bin/ffmpeg$suffix" -v error -nostdin -f lavfi -i color=c=black:s=96x64:d=0.3 -c:v libx264 -pix_fmt yuv420p -y "$tmp/probe.mp4"
"$dest/bin/ffprobe$suffix" -v error -show_entries stream=codec_name -of csv=p=0 "$tmp/probe.mp4" | tr -d '\r' | grep -Fx h264

# Real H.264-to-PNG proves that disabling auto-detection did not remove the compression codec.
"$dest/bin/ffmpeg$suffix" -v error -nostdin -i "$tmp/probe.mp4" -frames:v 1 -update 1 -y "$tmp/frame.png"
"$dest/bin/ffprobe$suffix" -v error -show_entries stream=codec_name -of csv=p=0 "$tmp/frame.png" | tr -d '\r' | grep -Fx png
