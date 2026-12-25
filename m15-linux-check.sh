#!/bin/bash
set -e
export PATH=/opt/node/bin:/opt/npm:$PATH
rm -rf /tmp/m15-linux
mkdir -p /tmp/m15-linux
GIT_DIR=/mnt/d/DEV/ai-command-center-port/.git/worktrees/m1-5 git archive HEAD | tar -x -C /tmp/m15-linux
cd /tmp/m15-linux
npm install --no-audit --no-fund --loglevel=error > /tmp/npm.log 2>&1 || { tail -5 /tmp/npm.log; exit 1; }
npx vitest run tests/unit/cli-provider-contract.test.ts 2>&1 | tail -70
