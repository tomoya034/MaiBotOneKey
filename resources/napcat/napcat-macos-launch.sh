#!/usr/bin/env bash
set -euo pipefail

export LC_ALL=C
export LANG=C

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
if [ "${1:-}" = "--runtime-root" ]; then
  script_dir="$(cd -- "${2:?NapCat runtime directory required}" && pwd -P)"
  shift 2
fi
qq_app="${NAPCAT_QQ_APP:-/Applications/QQ.app}"
qq_exe="$qq_app/Contents/MacOS/QQ"
qq_app_root="$qq_app/Contents/Resources/app"
qq_package="$qq_app_root/package.json"
qq_container="${NAPCAT_QQ_CONTAINER:-$HOME/Library/Containers/com.tencent.qq/Data}"
qq_documents="$qq_container/Documents"
qq_config="$qq_documents/napcat/config"
run_dir=""
package_lock=""
qq_pid=""

quote_js_string() {
  printf "%s" "$1" | sed "s/\\\\/\\\\\\\\/g; s/'/\\\\'/g"
}

patch_qq_package() {
  if perl -0777 -ne 'exit(/"main"\s*:\s*"[^"]*loadNapCat\.js"/ ? 0 : 1)' "$qq_package"; then
    echo "[napcat] QQ is already patched; resolve the existing integration before starting." >&2
    return 1
  fi

  cp "$qq_package" "$package_backup"
  cp "$package_backup" "$package_patched"
  LOADER_RELATIVE="$loader_relative" perl -0pi -e '
    my $value = $ENV{"LOADER_RELATIVE"};
    $value =~ s/\\/\\\\/g;
    $value =~ s/"/\\"/g;
    s/"main"\s*:\s*"[^"]*"/"main": "$value"/s or die "package.json main field not found\n";
  ' "$package_patched"

  if ! cmp -s "$package_backup" "$qq_package"; then
    echo "[napcat] QQ package changed during preparation." >&2
    return 1
  fi

  package_write_started=1
  if ! cp "$package_patched" "$qq_package" 2>/dev/null; then
    sudo cp "$package_patched" "$qq_package"
  fi
}

restore_qq_package() {
  if [ "${package_write_started:-0}" != 1 ] || cmp -s "$qq_package" "$package_backup"; then
    return 0
  fi
  if ! cmp -s "$qq_package" "$package_patched"; then
    echo "[napcat] QQ package changed externally; keeping the backup at $package_backup." >&2
    return 1
  fi
  cp "$package_backup" "$qq_package" 2>/dev/null || sudo cp "$package_backup" "$qq_package"
}

cleanup() {
  local exit_code=$?
  trap - EXIT
  trap '' HUP INT TERM

  # The background job table contains only this shell's child, even if a PID is reused.
  if [ -n "$qq_pid" ] && jobs -pr | grep -Fxq "$qq_pid"; then
    kill "$qq_pid" 2>/dev/null || true
    wait "$qq_pid" 2>/dev/null || true
  fi

  if ! restore_qq_package; then
    echo "[napcat] Manual recovery is required; the runtime and lock were kept." >&2
    exit 1
  fi
  if [ -n "$run_dir" ]; then rm -rf -- "$run_dir"; fi
  if [ -n "$package_lock" ]; then rmdir "$package_lock"; fi
  exit "$exit_code"
}

trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [ ! -f "$script_dir/napcat.mjs" ]; then
  echo "[napcat] NapCat runtime entry is missing: $script_dir/napcat.mjs" >&2
  exit 1
fi

if [ ! -x "$qq_exe" ]; then
  echo "[napcat] QQ executable not found: $qq_exe" >&2
  echo "[napcat] Install QQ for macOS, or set NAPCAT_QQ_APP=/path/to/QQ.app" >&2
  exit 1
fi

if [ ! -f "$qq_package" ] || [ -L "$qq_package" ]; then
  echo "[napcat] QQ package.json is missing or redirected: $qq_package" >&2
  exit 1
fi

# Serialise the patch across workspaces (including different QQ containers).
package_key="$(/usr/bin/stat -Lf '%d-%i' "$qq_app_root")"
lock_path="/tmp/maibot-onekey-qq-$package_key.lock"
if ! (umask 077; mkdir "$lock_path"); then
  echo "[napcat] Another launcher owns QQ, or its previous run requires recovery: $lock_path" >&2
  exit 1
fi
package_lock="$lock_path"

mkdir -p "$qq_documents"
if [ -L "$qq_documents/napcat" ] || [ -L "$qq_config" ]; then
  echo "[napcat] Refusing a redirected QQ configuration directory." >&2
  exit 1
fi
mkdir -p "$qq_config"
run_dir="$(mktemp -d "$qq_documents/.onekey-napcat.XXXXXXXX")"
qq_napcat="$run_dir/runtime"
mkdir "$qq_napcat"
loader_path="$qq_napcat/loadNapCat.js"
loader_relative="../../../../..$loader_path"
package_backup="$run_dir/package.original.json"
package_patched="$run_dir/package.patched.json"

export NAPCAT_WORKDIR="$qq_napcat"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --exclude '.git/' --exclude '/config/' "$script_dir/" "$qq_napcat/"
else
  cp -R "$script_dir/." "$qq_napcat/"
  rm -rf -- "$qq_napcat/config"
fi
ln -s "$qq_config" "$qq_napcat/config"
if [ ! -f "$qq_config/napcat.json" ] && [ -f "$script_dir/config/napcat.json" ]; then
  cp -n "$script_dir/config/napcat.json" "$qq_config/napcat.json"
fi

napcat_main="$(quote_js_string "$qq_napcat/napcat.mjs")"
napcat_workdir="$(quote_js_string "$qq_napcat")"
qq_app_root_js="$(quote_js_string "$qq_app_root")"
cat > "$loader_path" <<EOF
const { pathToFileURL } = require("url");
const hasNapcatParam = process.argv.includes("--no-sandbox") || process.argv.includes("--maibot-napcat");
const qqAppRoot = '$qq_app_root_js';
const qqPackage = require(qqAppRoot + "/package.json");
process.env.NAPCAT_WORKDIR = process.env.NAPCAT_WORKDIR || '$napcat_workdir';

if (hasNapcatParam) {
  (async () => {
    await import(pathToFileURL('$napcat_main').href);
  })();
} else {
  require(qqAppRoot + "/app_launcher/index.js");
  setImmediate(() => {
    global.launcher.installPathPkgJson.main = ((version) => {
      if (version >= 29271) return "./application.asar/app_launcher/index.js";
      if (version >= 28060) return "./application/app_launcher/index.js";
      return "./app_launcher/index.js";
    })(qqPackage.buildVersion);
  });
}
EOF

patch_qq_package

echo "[napcat] Launching QQ with NapCat"
"$qq_exe" --no-sandbox --maibot-napcat "$@" &
qq_pid=$!
set +e
wait "$qq_pid"
qq_status=$?
set -e
qq_pid=""
exit "$qq_status"
