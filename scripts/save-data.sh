#!/usr/bin/env bash
set -euo pipefail
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git add comments.json
if [ -d data ]; then git add data; fi
if git diff --cached --quiet; then exit 0; fi
git commit -m 'Preserve review data and resumable analysis checkpoints'
# Never force-push or resolve conflicting data automatically.
git pull --rebase origin main
git push origin HEAD:main
