#!/bin/sh
# GitHub Pages SPA fallback: 404.html must mirror index.html.
# Run after every index.html change before pushing.
cp "$(dirname "$0")/../index.html" "$(dirname "$0")/../404.html"
echo "404.html synced from index.html"
