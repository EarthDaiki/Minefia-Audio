#!/usr/bin/env bash
set -euo pipefail

# Build a pinned LGPL FFmpeg toolset with HTTP(S) and HLS enabled. Keep the
# source and dependency cache under Tauri's ignored target directory.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${1:?target triple required}"
case "$TARGET" in
  aarch64-apple-darwin) ARCH=arm64 ;;
  x86_64-apple-darwin) ARCH=x86_64 ;;
  *) echo "Unsupported macOS target: $TARGET" >&2; exit 2 ;;
esac

FFMPEG_VERSION=9.0.1
FFMPEG_SHA256=cf38e0e28c7e5605942c4a77755349b0145804a397af37eb1fb4c77cb237f635
OPENSSL_VERSION=3.5.7
OPENSSL_SHA256=a8c0d28a529ca480f9f36cf5792e2cd21984552a3c8e4aa11a24aa31aeac98e8
BUILD_ROOT="$ROOT/src-tauri/target/ffmpeg-network/$TARGET"
SOURCES="$BUILD_ROOT/sources"
DEPS="$BUILD_ROOT/deps"
PREFIX="$BUILD_ROOT/install"
OUT="$BUILD_ROOT/output"
MIN_MACOS=12.0

if [[ "$(uname -s)" != Darwin ]]; then
  echo "Building bundled macOS FFmpeg requires macOS and Xcode Command Line Tools." >&2
  exit 1
fi
for tool in clang make curl tar shasum pkg-config; do
  command -v "$tool" >/dev/null || { echo "Required build tool is missing: $tool" >&2; exit 1; }
done

mkdir -p "$SOURCES" "$DEPS" "$OUT"
fetch_verified() {
  local url="$1" path="$2" expected="$3" actual
  if [[ ! -f "$path" ]]; then
    echo "Downloading $(basename "$path")"
    curl --fail --location --retry 3 "$url" -o "$path.partial"
    mv "$path.partial" "$path"
  fi
  actual="$(shasum -a 256 "$path" | awk '{print $1}')"
  if [[ "$actual" != "$expected" ]]; then
    echo "SHA-256 verification failed for $path" >&2
    exit 1
  fi
}

FFMPEG_TARBALL="$SOURCES/ffmpeg-$FFMPEG_VERSION.tar.xz"
OPENSSL_TARBALL="$SOURCES/openssl-$OPENSSL_VERSION.tar.gz"
fetch_verified "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" "$FFMPEG_TARBALL" "$FFMPEG_SHA256"
fetch_verified "https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION/openssl-$OPENSSL_VERSION.tar.gz" "$OPENSSL_TARBALL" "$OPENSSL_SHA256"

FFMPEG_SOURCE="$SOURCES/ffmpeg-$FFMPEG_VERSION"
OPENSSL_SOURCE="$SOURCES/openssl-$OPENSSL_VERSION"
[[ -d "$FFMPEG_SOURCE" ]] || tar -xf "$FFMPEG_TARBALL" -C "$SOURCES"
[[ -d "$OPENSSL_SOURCE" ]] || tar -xf "$OPENSSL_TARBALL" -C "$SOURCES"

if [[ ! -f "$DEPS/lib/libssl.a" ]]; then
  echo "Building OpenSSL $OPENSSL_VERSION for $ARCH"
  OPENSSL_TARGET=darwin64-arm64-cc
  [[ "$ARCH" == x86_64 ]] && OPENSSL_TARGET=darwin64-x86_64-cc
  (
    cd "$OPENSSL_SOURCE"
    ./Configure "$OPENSSL_TARGET" --prefix="$DEPS" --libdir=lib \
      no-shared no-tests no-docs no-apps -mmacosx-version-min="$MIN_MACOS"
    make -j"$(sysctl -n hw.ncpu)"
    make install_sw
  )
fi

export PKG_CONFIG_PATH="$DEPS/lib/pkgconfig"
if [[ ! -x "$PREFIX/usr/local/bin/ffprobe" || ! -x "$PREFIX/usr/local/bin/ffmpeg" ]]; then
  echo "Building network-enabled LGPL FFmpeg $FFMPEG_VERSION for $ARCH"
  mkdir -p "$PREFIX"
  (
    cd "$FFMPEG_SOURCE"
    ./configure \
      --prefix=/usr/local --arch="$ARCH" --target-os=darwin \
      --cc="clang -arch $ARCH" --extra-cflags="-arch $ARCH -mmacosx-version-min=$MIN_MACOS" \
      --extra-ldflags="-arch $ARCH -mmacosx-version-min=$MIN_MACOS" \
      --enable-cross-compile --disable-gpl --disable-nonfree --disable-version3 \
      --disable-autodetect --enable-static --disable-shared --disable-debug \
      --disable-ffplay --disable-doc --enable-ffmpeg --enable-ffprobe \
      --disable-x86asm \
      --enable-openssl --enable-network \
      --enable-demuxer=hls --enable-protocol=http,https,tcp,tls,crypto,udp,file,pipe \
      --enable-encoder=aac --enable-decoder=aac \
      --enable-muxer=ipod,mp4,mov,adts,mp3,wav,matroska,webm,ogg,mpegts \
      --pkg-config-flags=--static
    make -j"$(sysctl -n hw.ncpu)"
    make DESTDIR="$PREFIX" install
  )
fi

mkdir -p "$OUT/bin" "$OUT/LICENSES"
cp "$PREFIX/usr/local/bin/ffmpeg" "$PREFIX/usr/local/bin/ffprobe" "$OUT/bin/"
chmod 755 "$OUT/bin/ffmpeg" "$OUT/bin/ffprobe"
cp "$FFMPEG_SOURCE/COPYING.LGPLv2.1" "$OUT/LICENSES/"
cp "$OPENSSL_SOURCE/LICENSE.txt" "$OUT/LICENSES/OPENSSL-LICENSE.txt"
cat > "$OUT/BUILDINFO.txt" <<EOF
Network-enabled LGPL FFmpeg build
FFmpeg: $FFMPEG_VERSION
Target: $TARGET
FFmpeg source: https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz
FFmpeg source SHA-256: $FFMPEG_SHA256
OpenSSL: $OPENSSL_VERSION (static TLS backend; Apache-2.0)
OpenSSL source SHA-256: $OPENSSL_SHA256
Enabled network support: HTTP, HTTPS, TCP, TLS, UDP
Enabled HLS demuxer: yes
Configuration: --disable-gpl --disable-nonfree --disable-version3 --enable-openssl --enable-network --enable-demuxer=hls
EOF

# Fail the packaging step if the requested network support was not compiled in.
PROTOCOLS="$("$OUT/bin/ffprobe" -protocols)"
DEMUXERS="$("$OUT/bin/ffprobe" -demuxers)"
for protocol in http https tcp tls; do
  printf '%s\n' "$PROTOCOLS" | grep -Eq "^[[:space:]]+$protocol[[:space:]]*$" || {
    echo "ffprobe is missing required protocol: $protocol" >&2; exit 1;
  }
done
printf '%s\n' "$DEMUXERS" | grep -Eq '[[:space:]]hls[[:space:]]' || {
  echo "ffprobe is missing the HLS demuxer" >&2; exit 1;
}
echo "Verified network protocols and HLS demuxer in $OUT/bin/ffprobe"
