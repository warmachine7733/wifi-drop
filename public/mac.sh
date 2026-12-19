#!/bin/bash
# Keeps this Mac in the WiFi Drop list without a page open. Files still need Accept.
#   Install or update:  curl -fsSL https://wifi-drop-ten.vercel.app/mac.sh | bash
#   Remove:             curl -fsSL https://wifi-drop-ten.vercel.app/mac.sh | bash -s remove
# Needs no password. Everything is inside your own Library folder.
set -euo pipefail

main() {
  local label=app.wifi-drop.receiver
  local dir="$HOME/Library/Application Support/WiFi Drop"
  local plist="$HOME/Library/LaunchAgents/$label.plist"
  local log="$HOME/Library/Logs/WiFi Drop.log"
  local source=https://raw.githubusercontent.com/warmachine7733/wifi-drop/main/receiver
  local domain
  domain="gui/$(id -u)"

  [ "$(uname -s)" = Darwin ] || { echo 'This installer is only for a Mac.' >&2; exit 1; }

  if [ "${1:-}" = remove ]; then
    launchctl bootout "$domain/$label" 2>/dev/null || true
    rm -rf "$dir" "$plist" "$log" "$HOME/.wifi-drop"
    echo 'WiFi Drop is removed. Files you received are still in the "WiFi Drop" folder in your home folder.'
    return
  fi

  local arch
  case "$(uname -m)" in arm64) arch=arm64 ;; *) arch=x64 ;; esac
  mkdir -p "$dir/app" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT

  if [ ! -x "$dir/node/bin/node" ]; then
    echo 'Downloading Node.js…'
    local dist=https://nodejs.org/dist/latest-v22.x line file
    curl -fsSL "$dist/SHASUMS256.txt" -o "$tmp/sums"
    line=$(grep -- "-darwin-$arch.tar.gz\$" "$tmp/sums")
    file=${line##* }
    curl -fL --progress-bar "$dist/$file" -o "$tmp/$file"
    (cd "$tmp" && printf '%s\n' "$line" | shasum -a 256 -c - >/dev/null) || { echo 'The Node.js download was damaged. Try again.' >&2; exit 1; }
    rm -rf "$dir/node"
    mkdir "$dir/node"
    tar -xzf "$tmp/$file" -C "$dir/node" --strip-components 1
  fi

  echo 'Downloading WiFi Drop…'
  local name
  for name in index.js package.json package-lock.json; do curl -fsSL "$source/$name" -o "$tmp/$name"; done
  launchctl bootout "$domain/$label" 2>/dev/null || true
  for name in index.js package.json package-lock.json; do mv "$tmp/$name" "$dir/app/$name"; done
  (cd "$dir/app" && PATH="$dir/node/bin:$PATH" npm ci --omit=dev --no-audit --no-fund --loglevel=error </dev/null)

  cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$dir/node/bin/node</string><string>$dir/app/index.js</string></array>
  <key>WorkingDirectory</key><string>$dir/app</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict></plist>
PLIST
  : >"$log"
  local try
  for try in 1 2 3 4 5; do # the old one can take a moment to stop
    launchctl bootstrap "$domain" "$plist" 2>/dev/null && break
    [ "$try" = 5 ] && { echo "Could not start WiFi Drop. Run: launchctl bootstrap $domain \"$plist\"" >&2; exit 1; }
    sleep 2
  done
  for try in $(seq 20); do
    if grep -q '^Ready' "$log"; then
      echo 'Done. This Mac is now in the WiFi Drop list, and starts by itself when you log in.'
      echo 'If macOS asks whether node may find devices on your local network, choose Allow.'
      return
    fi
    sleep 1
  done
  echo 'Installed, but it has not connected yet. This is what it says:' >&2
  tail -n 10 "$log" >&2
  exit 1
}

main "$@"
