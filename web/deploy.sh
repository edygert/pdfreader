#!/usr/bin/env bash
# Deploy the PWA (this directory) to AWS S3, fronted by CloudFront for HTTPS.
#
# Why the two-pass sync + cache headers:
#   - vendor/ and icons/ are immutable (the SW serves them cache-first), so they
#     get a 1-year, immutable Cache-Control and can sit in CloudFront forever.
#   - The app shell (index.html, *.js, *.css, manifest) is network-first in the
#     SW; it gets no-cache so a redeploy is picked up on the next launch and
#     CloudFront never pins a stale service worker.
#   - .webmanifest needs an explicit Content-Type (the CLI guesses octet-stream,
#     which can stop Chrome offering install).
#
# Usage:
#   web/deploy.sh <bucket> [cloudfront-distribution-id]
#   # or via env:
#   PDFREADER_BUCKET=my-bucket PDFREADER_CF_DIST=E123... web/deploy.sh
#
# Config (env overrides, then positional args):
#   PDFREADER_BUCKET   S3 bucket name                 (required)
#   PDFREADER_CF_DIST  CloudFront distribution id     (optional; enables invalidation)
#   PDFREADER_PREFIX   key prefix for path-based hosting; the app is served at
#                      /<prefix>/. Default when unset: "pdfreader". Set it to
#                      the empty string (PDFREADER_PREFIX=) to deploy to the
#                      bucket root, which also requires PDFREADER_ALLOW_ROOT=1.
#   PDFREADER_ALLOW_ROOT=1
#                      confirm a bucket-root deploy. Pass 2 syncs with --delete,
#                      so at the root it deletes every object in the bucket
#                      outside vendor/ and icons/, including other apps'
#                      prefixes. Without this flag an empty prefix is refused.
#   AWS_REGION         default: us-east-1
#   AWS_PROFILE        AWS CLI profile (optional; uses default credentials if unset)
#   DRY_RUN=1          show what would change, upload nothing

set -euo pipefail

WEB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BUCKET="${PDFREADER_BUCKET:-${1:-}}"
DISTRIBUTION_ID="${PDFREADER_CF_DIST:-${2:-}}"
REGION="${AWS_REGION:-us-east-1}"
PROFILE="${AWS_PROFILE:-}"
# Key prefix for path-based hosting (pdfreader -> /pdfreader/). "-" rather than
# ":-": an unset variable takes the default, an explicitly empty one means root.
PREFIX="${PDFREADER_PREFIX-pdfreader}"
PREFIX="${PREFIX#/}" ; PREFIX="${PREFIX%/}"            # strip surrounding slashes
DEST_SUFFIX="${PREFIX:+$PREFIX/}"                       # "" at root, "pdfreader/" otherwise
URL_PREFIX="${PREFIX:+/$PREFIX}"                        # "" at root, "/pdfreader" otherwise

if [[ -z "$BUCKET" ]]; then
  echo "error: S3 bucket required (pass as \$1 or set PDFREADER_BUCKET)" >&2
  echo "usage: web/deploy.sh <bucket> [cloudfront-distribution-id]" >&2
  exit 2
fi

# A root deploy's --delete (pass 2) would prune every object in the bucket
# outside vendor/ and icons/, including other apps' prefixes. Require an
# explicit opt-in.
if [[ -z "$PREFIX" && "${PDFREADER_ALLOW_ROOT:-}" != "1" ]]; then
  echo "error: empty PDFREADER_PREFIX means deploying to the bucket root, where" >&2
  echo "       the app-shell sync's --delete removes every object outside" >&2
  echo "       vendor/ and icons/ (including other apps' prefixes)." >&2
  echo "       Set PDFREADER_ALLOW_ROOT=1 to confirm, or set PDFREADER_PREFIX." >&2
  exit 2
fi

command -v aws >/dev/null 2>&1 || { echo "error: aws CLI not found" >&2; exit 1; }

AWS=(aws --region "$REGION")
[[ -n "$PROFILE" ]] && AWS+=(--profile "$PROFILE")
SYNC_OPTS=()
[[ "${DRY_RUN:-}" == "1" ]] && SYNC_OPTS+=(--dryrun)

# Never upload the scripts themselves or the README to the public site.
COMMON_EXCLUDES=(--exclude ".DS_Store" --exclude "deploy.sh" --exclude "bootstrap-aws.sh" --exclude "README.md" --exclude "*.test.mjs")

echo "==> Deploying $WEB_DIR -> s3://$BUCKET/${DEST_SUFFIX}  (region=$REGION${PROFILE:+ profile=$PROFILE})"

# Pass 1: immutable assets (vendor/, icons/) with a long, immutable cache.
# --delete is scoped by the include filters and the prefix, so it only prunes
# removed vendor/icons objects under this app's prefix.
echo "==> [1/3] vendor/ + icons/  (cache-first, 1-year immutable)"
"${AWS[@]}" s3 sync "$WEB_DIR/" "s3://$BUCKET/${DEST_SUFFIX}" --delete \
  "${SYNC_OPTS[@]}" \
  --exclude "*" --include "vendor/*" --include "icons/*" \
  --cache-control "public, max-age=31536000, immutable"

# Pass 2: app shell with no-cache. --delete here prunes removed app files but
# excludes vendor/icons so it can't touch what pass 1 manages.
echo "==> [2/3] app shell  (network-first, no-cache)"
"${AWS[@]}" s3 sync "$WEB_DIR/" "s3://$BUCKET/${DEST_SUFFIX}" --delete \
  "${SYNC_OPTS[@]}" \
  "${COMMON_EXCLUDES[@]}" \
  --exclude "vendor/*" --exclude "icons/*" \
  --cache-control "no-cache"

# Pass 3: fix the manifest's Content-Type (and keep it no-cache).
if [[ "${DRY_RUN:-}" != "1" ]]; then
  echo "==> [3/3] manifest Content-Type -> application/manifest+json"
  "${AWS[@]}" s3 cp \
    "s3://$BUCKET/${DEST_SUFFIX}manifest.webmanifest" "s3://$BUCKET/${DEST_SUFFIX}manifest.webmanifest" \
    --metadata-directive REPLACE \
    --content-type "application/manifest+json" \
    --cache-control "no-cache"
else
  echo "==> [3/3] (dry run) skipping manifest Content-Type fix"
fi

# Invalidate only the network-first app shell at the edge; the immutable
# vendor/icons assets are intentionally left cached.
if [[ -n "$DISTRIBUTION_ID" && "${DRY_RUN:-}" != "1" ]]; then
  echo "==> CloudFront invalidation ($DISTRIBUTION_ID)"
  # Invalidate the network-first app shell under this app's path (plus the
  # bare prefix + trailing-slash entry points handled by the dir-index function).
  "${AWS[@]}" cloudfront create-invalidation \
    --distribution-id "$DISTRIBUTION_ID" \
    --paths "${URL_PREFIX:-/}" "$URL_PREFIX/" "$URL_PREFIX/index.html" \
            "$URL_PREFIX/sw.js" "$URL_PREFIX/app.js" "$URL_PREFIX/styles.css" \
            "$URL_PREFIX/pdf.js" "$URL_PREFIX/state.js" "$URL_PREFIX/shortcuts.js" \
            "$URL_PREFIX/manifest.webmanifest" \
    --query 'Invalidation.{Id:Id,Status:Status}' --output table
elif [[ -z "$DISTRIBUTION_ID" ]]; then
  echo "==> No CloudFront distribution id given — skipping invalidation."
  echo "    (pass it as \$2 or set PDFREADER_CF_DIST to invalidate the app shell)"
fi

echo "==> Done."
