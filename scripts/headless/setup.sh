#!/usr/bin/env bash
# Installs a headless Chromium with working WebGL in a network-restricted sandbox.
#
# ## Why this is not just `npx playwright install`
#
# This environment can only reach the npm registry (and PyPI). Playwright and Puppeteer both
# download their browser from cdn.playwright.dev / storage.googleapis.com, which are blocked, and
# there is no apt access for system packages. So:
#
#   1. Browser binary: `@sparticuz/chromium` ships an AWS-Lambda build of Chromium *inside* its npm
#      tarball. It arrives as a Brotli-compressed blob and self-extracts on first use.
#   2. Missing system libraries: that build links libnss3/libnspr4/libnssutil3, which are not
#      installed and cannot be apt-installed. But NSS is only used for TLS certificate
#      verification, and a local file:// or 127.0.0.1 page never touches it. So we link the binary
#      against generated stub libraries that export every symbol it imports, at the exact version
#      nodes it asks for. Chromium then starts, and its network stack sits inert.
#   3. Graphics: there is no GPU and no display, so rendering runs through ANGLE's SwiftShader
#      software rasteriser. It is slow (~15-20 fps on this scene) but it is a *real* WebGL 2.0
#      context with float render targets, which is what the renderer needs.
#
# The shim sources live next to this script and are regenerated from the binary's own undefined
# symbols, so they stay correct if the Chromium version changes -- see `--regen`.
#
# Usage:
#   scripts/headless/setup.sh            # install into /tmp
#   scripts/headless/setup.sh --regen    # rebuild the NSS shims from the current binary
set -euo pipefail

PREFIX="${HEADLESS_PREFIX:-/tmp}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHROME="$PREFIX/chromium"
LIBS="$PREFIX/stublibs"

# Resolve every NSS/NSPR symbol the binary imports and emit a C file plus a linker version script.
gen_shims() {
  local binary="$1"
  echo "== generating NSS/NSPR shims from $binary =="
  python3 - "$binary" "$PREFIX" <<'PY'
import subprocess, sys, os
binary, prefix = sys.argv[1], sys.argv[2]
out = subprocess.run(['nm', '-D', '--undefined-only', binary], capture_output=True, text=True).stdout
groups = {'nss3': {}, 'nssutil3': {}, 'nspr4': {}}
for line in out.splitlines():
    if not line.strip().endswith(tuple('0123456789')) and '@' not in line:
        pass
    tok = line.strip().split()[-1] if line.strip() else ''
    if '@' in tok:
        name, ver = tok.split('@', 1)
    else:
        # libnspr4 symbols are imported *unversioned* (PR_Init, PR_Now, ...), so a generator that
        # only looks at versioned imports silently produces an empty libnspr4 and Chromium fails
        # to load with "libnspr4.so: cannot open shared object file" -- which is what happened,
        # and which reads like a missing file rather than like a bug in this script.
        name, ver = tok, None
    if not name:
        continue
    if not name.isidentifier() and not name.replace('_', '').isalnum():
        continue
    if name.startswith('PR_'):
        groups['nspr4'][name] = ver or 'NSPR_4.0'
    elif ver and ver.startswith('NSSUTIL'):
        groups['nssutil3'][name] = ver
    elif ver and ver.startswith('NSS_'):
        groups['nss3'][name] = ver
for lib, syms in groups.items():
    src = ['#include <stdint.h>', '/* Generated: inert stubs so Chromium can start without system NSS. */', '']
    nodes = {}
    for name, ver in syms.items():
        src.append(f'void* {name}(void) {{ return 0; }}')
        nodes.setdefault(ver, []).append(name)
    for ver, names in nodes.items():
        for n in names:
            src.append(f'__asm__(".symver {n},{n}@{ver}");')
    open(os.path.join(prefix, f'{lib}.c'), 'w').write('\n'.join(src) + '\n')
    open(os.path.join(prefix, f'{lib}.map'), 'w').write('\n'.join(f'{v} {{ }};' for v in nodes) + '\n')
    print(f'  lib{lib}: {len(syms)} symbols')
PY
}

if [ "${1:-}" = "--regen" ]; then
  gen_shims "$CHROME"
fi

# --- 1. Fetch and extract the browser -------------------------------------------------------
if [ ! -x "$CHROME" ]; then
  echo "== fetching Chromium via @sparticuz/chromium =="
  mkdir -p "$PREFIX/fetch" && cd "$PREFIX/fetch"
  [ -f package.json ] || npm init -y >/dev/null 2>&1
  npm install @sparticuz/chromium --silent
  cat > extract.mjs <<'EOF'
import chromium from '@sparticuz/chromium';
console.log(await chromium.executablePath());
EOF
  EXTRACTED="$(node extract.mjs)"
  echo "   extracted to $EXTRACTED"
  # The package self-extracts to a temp path; move it to a stable location.
  if [ "$EXTRACTED" != "$CHROME" ]; then mv "$EXTRACTED" "$CHROME"; fi
fi
chmod +x "$CHROME"

# --- 2. Build the NSS/NSPR shims ------------------------------------------------------------
mkdir -p "$LIBS"
if [ ! -f "$LIBS/libnss3.so" ]; then
  gen_shims "$CHROME"
  for cfg in nss3:nss3 nssutil3:nssutil3 nspr4:nspr4; do
    lib="${cfg%%:*}"; src="${cfg##*:}"
    gcc -shared -fPIC -o "$LIBS/lib$lib.so" "$PREFIX/$src.c" \
        -Wl,--version-script="$PREFIX/$src.map" 2>/dev/null
  done
fi

# --- 3. Verify ------------------------------------------------------------------------------
echo "== verifying =="
VERSION="$(LD_LIBRARY_PATH="$LIBS" "$CHROME" --version 2>/dev/null | head -1)"
echo "   $VERSION"
echo "   libs: $(ls "$LIBS" | tr '\n' ' ')"
echo
echo "Launch (WebGL via SwiftShader):"
echo "  LD_LIBRARY_PATH=$LIBS $CHROME --headless=new --no-sandbox \\"
echo "    --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader \\"
echo "    --disable-dev-shm-usage --remote-debugging-port=9222 --user-data-dir=/tmp/cprofile about:blank"
