#!/usr/bin/env bash
#
# Updates the vendored @inspektor-gadget/ig-desktop package.
#
# Usage:
#   ./scripts/update-ig-vendor.sh                        # local copy (default: sibling ../ig-desktop)
#   ./scripts/update-ig-vendor.sh /path/to/ig-desktop    # local copy from explicit path
#   ./scripts/update-ig-vendor.sh --release v0.3.3       # download from GitHub release
#   ./scripts/update-ig-vendor.sh --release latest        # download latest release

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(dirname "$SCRIPT_DIR")"
VENDOR_DIR="$PLUGIN_DIR/vendor/ig-desktop"
REPO="inspektor-gadget/ig-desktop"

# --- Shared helpers ---

rewrite_react_imports() {
  echo "Rewriting react wrapper imports..."
  local react_src="$VENDOR_DIR/react/src"

  # Runtime imports: '@inspektor-gadget/frontend' → '../../dist-lib/ig-frontend.js'
  for f in "$react_src"/index.ts "$react_src"/IGProvider.tsx "$react_src"/SvelteWrapper.tsx; do
    if [[ -f "$f" ]]; then
      sed -i "s|from '@inspektor-gadget/frontend'|from '../../dist-lib/ig-frontend.js'|g" "$f"
    fi
  done

  # JSDoc comment: '@inspektor-gadget/frontend/' → '@inspektor-gadget/ig-desktop/frontend/'
  if [[ -f "$react_src/SvelteWrapper.tsx" ]]; then
    sed -i "s|@inspektor-gadget/frontend/|@inspektor-gadget/ig-desktop/frontend/|g" "$react_src/SvelteWrapper.tsx"
  fi
}

install_dependencies() {
  cd "$PLUGIN_DIR"
  if [[ -n "$1" ]]; then
    # Match the compiler's runtime without changing the plugin's release pin or lockfile.
    npm install --no-save "$1"
  else
    npm ci
  fi
}

clean_vendor() {
  echo "Cleaning vendor directory..."
  rm -rf "$VENDOR_DIR/dist-lib" "$VENDOR_DIR/react/src" "$VENDOR_DIR/metadata.json"
  mkdir -p "$VENDOR_DIR/react/src"
}

# --- Release mode ---

update_from_release() (
  local tag="$1"

  # Require gh CLI
  if ! command -v gh &>/dev/null; then
    echo "ERROR: 'gh' CLI is required for --release mode."
    echo "Install: https://cli.github.com/"
    exit 1
  fi

  # Resolve 'latest' to actual tag
  if [[ "$tag" == "latest" ]]; then
    echo "Resolving latest release..."
    tag=$(gh release view --repo "$REPO" --json tagName --jq '.tagName')
    echo "Latest release: $tag"
  fi

  echo "Downloading ig-frontend-lib.tar.gz from $REPO@$tag..."
  local tmpdir
  tmpdir=$(mktemp -d)
  trap 'rm -rf "$tmpdir"' EXIT

  gh release download "$tag" --repo "$REPO" --pattern "ig-frontend-lib.tar.gz" --dir "$tmpdir"

  if [[ ! -f "$tmpdir/ig-frontend-lib.tar.gz" ]]; then
    echo "ERROR: ig-frontend-lib.tar.gz not found in release $tag"
    echo "The release may not have the frontend library artifact attached."
    exit 1
  fi

  clean_vendor

  echo "Extracting tarball into $VENDOR_DIR..."
  tar -xzf "$tmpdir/ig-frontend-lib.tar.gz" -C "$VENDOR_DIR"

  rewrite_react_imports

  local svelte_version=""
  if [[ -f "$VENDOR_DIR/metadata.json" ]]; then
    svelte_version=$(node -p "require(process.argv[1]).svelteVersion || ''" "$VENDOR_DIR/metadata.json")
  fi
  install_dependencies "${svelte_version:+svelte@$svelte_version}"

  echo ""
  echo "Done! Vendored from release $tag. Run 'npm run build' to verify."
)

# --- Local copy mode ---

update_from_local() {
  local ig_repo="$1"
  local ig_frontend="$ig_repo/frontend"

  # Validate source
  if [[ ! -f "$ig_frontend/dist-lib/ig-frontend.js" ]]; then
    echo "ERROR: $ig_frontend/dist-lib/ig-frontend.js not found."
    echo "For desktop main, run 'npm ci && npm run build:lib' in $ig_frontend using Node 24 first."
    exit 1
  fi

  local svelte_dir
  svelte_dir=$(cd "$ig_frontend/node_modules/svelte" && pwd -P)
  echo "Source: $ig_frontend"
  echo "Target: $VENDOR_DIR"
  echo ""

  clean_vendor

  # Copy dist-lib (pre-built library + assets + Monaco chunks)
  echo "Copying dist-lib/..."
  cp -r "$ig_frontend/dist-lib" "$VENDOR_DIR/dist-lib"

  # Copy react wrapper source files
  cp -R "$ig_frontend/react/src/." "$VENDOR_DIR/react/src/"

  # Ensure package.json exists
  if [[ ! -f "$VENDOR_DIR/package.json" ]]; then
    echo "Creating vendor package.json..."
    cat > "$VENDOR_DIR/package.json" <<'PKGJSON'
{
  "name": "@inspektor-gadget/ig-desktop",
  "private": true,
  "version": "0.0.1",
  "type": "module",
  "exports": {
    "./frontend": "./dist-lib/ig-frontend.js",
    "./frontend/react": "./react/src/index.ts",
    "./frontend/dist-lib/*": "./dist-lib/*"
  },
  "peerDependencies": {
    "react": "^18.0.0 || ^19.0.0",
    "svelte": "^5.0.0"
  }
}
PKGJSON
  fi

  rewrite_react_imports

  install_dependencies "$svelte_dir"

  echo ""
  echo "Done! Run 'npm run build' to verify."
}

# --- Main ---

if [[ "${1:-}" == "--release" ]]; then
  if [[ -z "${2:-}" ]]; then
    echo "ERROR: --release requires a tag argument (e.g. --release v0.3.3 or --release latest)"
    exit 1
  fi
  update_from_release "$2"
else
  update_from_local "${1:-$PLUGIN_DIR/../ig-desktop}"
fi
