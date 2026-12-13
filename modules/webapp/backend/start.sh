#!/bin/sh
cd /usr/src/app/util || exit $?

npm install || exit $?

MONGO_HOST="${MONGO_HOST:-mongodb}" node mongo-setup.js || exit $?

cd .. || exit $?

node scripts/backfill-users-schema.js || exit $?

exec node server.js