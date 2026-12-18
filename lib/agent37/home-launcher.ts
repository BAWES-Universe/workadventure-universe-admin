import { HOME_PAGE_PATH, HOME_PAGE_URL } from '@/lib/agent37/home-page';

/**
 * Inspect the root-owned launcher, not the mutable setup marker under the user's home. The pre-Home
 * image (2385bed4) passed about:blank to Chromium. Requiring both that exact launch and a pre-5
 * setup keeps a later image rebuild, a single blank tab or an inconclusive read from authorising erasure.
 * Only closed codes leave the machine. The browser check is for a fresh replacement, never an old session.
 */
export const HOME_LAUNCHER_CHECK = String.raw`python3 -I - <<'PY'
from pathlib import Path
import re
up = Path('/usr/local/bin/universe-up')
home = Path('${HOME_PAGE_PATH}')
policy = Path('/etc/chromium/policies/managed/universe.json')
info = up.lstat()
if not up.is_file() or up.is_symlink() or info.st_uid != 0 or info.st_mode & 0o022:
    print('unknown')
else:
    script = up.read_text()
    if home.is_file() and policy.is_file() and 'HOME_URL="file://${HOME_PAGE_PATH}"' in script and '"$HOME_URL" >>"$LOGS/chromium.log"' in script:
        print('home')
    elif not home.exists() and not policy.exists() and re.search(r'^VERSION="[1-4]"$', script, re.M) and re.search(r'^\s+about:blank >>"\$LOGS/chromium\.log"', script, re.M):
        print('pre_home')
    else:
        print('unknown')
PY`;

export const FRESH_HOME_CHECK = String.raw`python3 -I - <<'PY'
import json, urllib.request
with urllib.request.build_opener(urllib.request.ProxyHandler({})).open('http://127.0.0.1:9222/json/list') as response:
    print('home' if any(t.get('type') == 'page' and t.get('url') == '${HOME_PAGE_URL}' for t in json.load(response)) else 'unknown')
PY`;
