#!/usr/bin/env bash
# 从 GitHub release 恢复历史记录。Restore published history from the GitHub release.
set -euo pipefail
mode=${1:?Usage: marketplace-release.sh restore|publish repository directory}
repo=${2:?A repository is required.}
directory=${3:?A directory is required.}
tag=extension-marketplace

case "$mode" in
  restore)
    mkdir -p "$directory"
    if [[ -n "$(ls -A "$directory")" ]]; then
      echo "The history directory must be empty." >&2
      exit 1
    fi
    existing=$(gh api --paginate "repos/$repo/releases?per_page=100" \
      --jq ".[] | select(.tag_name == \"$tag\") | .tag_name")
    if [[ -z "$existing" ]]; then exit 0; fi
    assets=$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')
    if grep -Fxq 'marketplace-v1.zip' <<< "$assets"; then
      gh release download "$tag" --repo "$repo" --pattern 'marketplace-v1.zip' --dir "$directory"
      unzip -q "$directory/marketplace-v1.zip" -d "$directory"
      rm "$directory/marketplace-v1.zip"
      exit 0
    fi
    gh release download "$tag" --repo "$repo" --pattern index.json --dir "$directory"
    domain=$(jq -r '.r2Domain // ""' "$directory/index.json")
    while IFS= read -r archive; do
      if [[ -n "$domain" ]]; then
        curl --fail --silent --show-error --location --retry 3 \
          "https://$domain/extensions/$archive" --output "$directory/$archive"
      else
        gh release download "$tag" --repo "$repo" --pattern "$archive" --dir "$directory"
      fi
    done < <(jq -r '.extensions[] | "\(.slug)-\(.sha256).zip"' "$directory/index.json")
    ;;
  publish)
    directory=$(cd "$directory" && pwd)
    snapshot="$(dirname "$directory")/marketplace-v1.zip"
    if [[ -e "$snapshot" ]]; then
      echo "The marketplace snapshot already exists: $snapshot" >&2
      exit 1
    fi
    (cd "$directory" && zip -q -0 -r "$snapshot" marketplace index.json ./*.zip)
    existing=$(gh api --paginate "repos/$repo/releases?per_page=100" \
      --jq ".[] | select(.tag_name == \"$tag\") | .tag_name")
    domain=$(jq -r '.r2Domain // ""' "$directory/index.json")
    packages=()
    if [[ -z "$domain" ]]; then packages=("$directory"/*.zip); fi
    if [[ -z "$existing" ]]; then
      gh release create "$tag" --repo "$repo" --target "${GITHUB_SHA:?A revision is required.}" \
        --prerelease --title 'Extension Marketplace' --notes-file "$directory/README.md" \
        "${packages[@]}" "$snapshot" "$directory/index.json"
      exit 0
    fi
    assets=$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')
    for archive in "${packages[@]}"; do
      if ! grep -Fxq "$(basename "$archive")" <<< "$assets"; then
        gh release upload "$tag" "$archive" --repo "$repo"
      fi
    done
    gh release upload "$tag" "$snapshot" --repo "$repo" --clobber
    gh release upload "$tag" "$directory/index.json" --repo "$repo" --clobber
    gh release edit "$tag" --repo "$repo" --notes-file "$directory/README.md"
    ;;
  *)
    echo "Unknown marketplace release operation: $mode" >&2
    exit 1
    ;;
esac
