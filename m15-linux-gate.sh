#!/bin/bash
set -e
export PATH=/opt/node/bin:/opt/npm:$PATH
rm -rf /tmp/m15-linux
mkdir -p /tmp/m15-linux
GIT_DIR=/mnt/d/DEV/ai-command-center-port/.git/worktrees/m1-5 git archive HEAD | tar -x -C /tmp/m15-linux
cd /tmp/m15-linux
npm install --no-audit --no-fund --loglevel=error > /tmp/npm.log 2>&1 || { tail -5 /tmp/npm.log; exit 1; }
npx vitest run --coverage > /tmp/vitest-linux.log 2>&1; echo "VITEST_EXIT:$?"
grep -E "Test Files|Tests " /tmp/vitest-linux.log | tail -2
node scripts/check-coverage.mjs; echo "GATE_EXIT:$?"
python3 -c "
import json
d = json.load(open('coverage/coverage-summary.json'))
for suffix in ('src/server/workspace/identity-probe.ts', 'src/server/workspace/posix-apply-backend.ts'):
    k = next(key for key in d if key.endswith(suffix))
    v = d[k]
    print(k, 'lines', v['lines']['pct'], 'branches', v['branches']['pct'])
"
