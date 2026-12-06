#!/usr/bin/env bash
set -euo pipefail

ROOT="E:/remote-pc-toolchain"
JDK="$ROOT/jdk/jdk-21.0.13.1+2"
SDK="$ROOT/android"
BT="$SDK/build-tools/35.0.0"
PLATFORM="$SDK/platforms/android-35"

export PATH="/e/remote-pc-toolchain/jdk/jdk-21.0.13.1+2/bin:$PATH"
export JAVA_HOME="E:\\remote-pc-toolchain\\jdk\\jdk-21.0.13.1+2"

cd "$(dirname "$0")"
mkdir -p build
work="$(mktemp -d build/apk.XXXXXX)"
mkdir -p "$work/gen" "$work/classes" "$work/dex"

"$BT/aapt2.exe" link \
  -o "$work/base.apk" \
  -I "$PLATFORM/android.jar" \
  --manifest AndroidManifest.xml \
  --java "$work/gen" \
  --min-sdk-version 24 \
  --target-sdk-version 35 \
  --version-code 3 \
  --version-name 1.2

"$JDK/bin/javac.exe" -source 8 -target 8 \
  -bootclasspath "$PLATFORM/android.jar" \
  -cp "$PLATFORM/android.jar" \
  -d "$work/classes" \
  src/com/aaw/remotepc/*.java

"$BT/d8.bat" --lib "$PLATFORM/android.jar" --output "$work/dex" \
  $(find "$work/classes" -name '*.class' -print)

python - "$work" <<'PYTHON'
import sys
import zipfile
from pathlib import Path
work = Path(sys.argv[1])
with zipfile.ZipFile(work / 'base.apk', 'a', zipfile.ZIP_DEFLATED) as artifact:
    artifact.write(work / 'dex' / 'classes.dex', 'classes.dex')
PYTHON

"$BT/zipalign.exe" -f -p 4 "$work/base.apk" "$work/aligned.apk"

if [ ! -f build/debug.jks ]; then
  "$JDK/bin/keytool.exe" -genkeypair -keystore build/debug.jks \
    -storepass 123456 -keypass 123456 -alias aaw \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Agent Remote, OU=AAW, O=AAW, L=Local, ST=Local, C=CN" >/dev/null 2>&1
fi

"$BT/apksigner.bat" sign --ks build/debug.jks \
  --ks-pass pass:123456 --key-pass pass:123456 \
  --out "$work/AgentRemote.apk" "$work/aligned.apk"

"$BT/apksigner.bat" verify --print-certs "$work/AgentRemote.apk"
if [ -f AgentRemote.apk ]; then
    previous="$("$BT/apksigner.bat" verify --print-certs AgentRemote.apk | grep 'certificate SHA-256 digest')"
    updated="$("$BT/apksigner.bat" verify --print-certs "$work/AgentRemote.apk" | grep 'certificate SHA-256 digest')"
    if [ "$previous" != "$updated" ]; then
        echo "Existing APK uses a different signing key. The installed app cannot be upgraded with this key." >&2
        exit 1
    fi
fi
cp "$work/AgentRemote.apk" AgentRemote.apk
if [ -f "$work/AgentRemote.apk.idsig" ]; then
    cp "$work/AgentRemote.apk.idsig" AgentRemote.apk.idsig
fi
ls -lh AgentRemote.apk
