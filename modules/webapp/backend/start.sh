#!/bin/sh
cd /usr/src/app/util || exit $?

npm install || exit $?

MONGO_HOST="${MONGO_HOST:-mongodb}" node mongo-setup.js || exit $?

cd .. || exit $?

node server.js