#!/usr/bin/env sh
cd "$(dirname "$0")/.." || exit 1
exec node scripts/create-initial-admin.js
