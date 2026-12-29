/**
 * What a Brick runs on its own computer to look at it (lib/computer-look.ts). Text only, pure: nothing here reaches a machine.
 *
 * It is a FIXED program with four verbs (system, files, read, search). No command of the person's or of the model's is ever run: a folder, a file name or a word to
 * search for travels as base64 data and is only ever compared or opened. It only reads. It runs as the computer's own user, never root, and keeps to the home folder:
 * hidden files and folders (the agent's settings and keys, the browser's profile with its sign-ins) are never listed, read or searched, and a link that leads out of
 * the home folder or into a hidden one is refused. Only a file with one name is looked at. It travels with the command, so computers made before it need no new image.
 *
 * Passwords and keys are taken out HERE, on whole lines of the whole file, before anything is cut into a page or a match: a filter that only sees the cut piece can
 * miss the words that mark a secret. A file that is a key by its name is never opened. Orbit filters what comes back once more (lib/computer-redact).
 *
 * A text file that mentions a password or key anywhere (Khalid, 26 Dec: ask once) is not read or quoted until the person says yes on a card: the look names it and
 * its fingerprint instead. The yes comes back as `allow`, and opens that file only while it holds exactly what it held. What is shown is read from a copy taken
 * with the fingerprint, so it is the very content that was asked about. A file too large to fingerprint stays closed.
 */

import { gzipSync } from 'node:zlib';
import { reportFailure } from '@/lib/report-failure';

export type LookAsk =
  | { verb: 'system' }
  | { verb: 'files'; path?: string; query?: string }
  | { verb: 'read'; path: string; offset?: number; allow?: ClosedFile[] }
  | { verb: 'search'; query: string; path?: string; allow?: ClosedFile[] };

/** A file as the person was asked about it, and as they said yes to it: where it is and the fingerprint of what was in it then. */
export interface ClosedFile {
  path: string;
  sha256: string;
}

/** The most files one look keeps closed, and one yes opens. */
export const CLOSED_FILES_MAX = 40;

export const LOOK_SCRIPT = String.raw`import base64, bisect, codecs, glob, hashlib, io, json, os, re, shutil, stat, subprocess, sys, tempfile, time, wave

ask = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
HOME = os.path.realpath(os.environ.get('HOME') or '/home/node')
SKIP = ('node_modules', '__pycache__')
UNTIL = time.time() + 8
# A look is ended on the machine at 15 seconds: a page or a search stops itself before that, and says so
STOP_AT = time.time() + 11
CUT = '[the rest could not be read in time]'
LISTED = 200
READ_CHARS = 12000
MATCHES = 40
LINE_BYTES = 1000000
HIDDEN = '[a line with a password or key is not shown]'
# The files the person said yes to, each as it was then
ALLOWED = frozenset((str(one.get('path')), str(one.get('sha256'))) for one in (ask.get('allow') or []) if isinstance(one, dict))
CLOSED_MAX = 40
CHECKED_BYTES = 100000000
TOO_LONG = '[a very long line is not shown]'

# Files whose whole content is a secret: named and sized, never opened
KEY_FILE = re.compile(r'(?i)(\.(pem|key|p12|pfx|ppk|jks|keystore|kdbx|env)$|^id_(rsa|dsa|ecdsa|ed25519)(?![a-z0-9]))')
KEY_BEGIN = re.compile(r'-----BEGIN[A-Z0-9 ]{0,100}PRIVATE KEY[A-Z0-9 ]{0,100}-----')
KEY_END = re.compile(r'-----END[A-Z0-9 ]{0,100}PRIVATE KEY[A-Z0-9 ]{0,100}-----')
# A secret's name, one definition for every rule below (lib/computer-redact says the same). Every repeat has a limit, so one very long line cannot stall a look
NAMES = r'(?:(?:(?:password|passwd|passphrase|passcode|secret|credential|api[_-]?key|private[_-]?key|access[_-]?key|(?:encryption|signing|master|session|jwt|stripe|client)[_-]?key)s?|token|authorization|x-auth-token|(?<![a-z])auth_config|(?:docker|registry)[_-]?auth[_-]?config|dockerconfigjson|dockercfg)\d{0,4}(?![a-z0-9])[\w-]{0,200}|(?<![a-z])(?:pass|pwd|pin|pw)(?![a-z0-9]))'
# Every name for a secret holds one of these (lower-cased)
NAME_HINTS = ('pass', 'secret', 'credential', 'key', 'token', 'auth', 'pwd', 'pin', 'pw', 'docker')
# The shapes of a secret on one line, each with the words one of which it cannot do without: a line is tried only against those it could match, which spares most lines of a large file
SECRETS = [(words, re.compile(shape)) for words, shape in (
    # A name and its value, also a quoted name with its value after a comma, as define('DB_PASSWORD', 'x')
    (NAME_HINTS, r'(?i)' + NAMES + r'(?:["\']?(?:\s{0,20}\])?\s*(?::|=>|=)\s*["\']?[^\s"\']|["\']\s{0,20},\s{0,20}["\'][^\s"\'])'),
    # A setting of a Dockerfile, written with a space
    (('env', 'arg'), r'(?i)^\s{0,20}(?:ENV|ARG)\s+[\w.-]{0,80}?(?:' + NAMES + r'|_key)\s+[^\s=]'),
    # A variable written as settings of the environment are, as STRIPE_KEY=x
    (('_key',), r'[A-Z0-9]_KEY["\']?(?:\s{0,20}\])?\s{0,20}[:=]\s{0,20}["\']?[^\s"\'=]'),
    # A netrc login
    (('password',), r'(?i)^\s*password\s+\S+\s*$|\b(?:machine|login)\s+\S{1,200}\s+password\s+\S'),
    (('cjt_',), r'\bcjt_[A-Za-z0-9_-]+'),
    (('k-',), r'\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}'),
    (('k_',), r'\b(sk|rk)_(live|test)_[A-Za-z0-9]{8,}'),
    (('whsec_',), r'\bwhsec_[A-Za-z0-9]{8,}'),
    (('ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'), r'\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}'),
    (('glpat-',), r'\bglpat-[A-Za-z0-9_-]{8,}'),
    (('aiza',), r'\bAIza[A-Za-z0-9_-]{20,}'),
    (('npm_',), r'\bnpm_[A-Za-z0-9]{20,}'),
    (('xox',), r'\bxox[abprs]-[A-Za-z0-9-]{8,}'),
    (('akia',), r'\bAKIA[0-9A-Z]{12,}'),
    (('eyj',), r'\beyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{6,}|\beyJ[A-Za-z0-9_-]{4000}'),
    (('authorization', 'x-api-key', 'x-auth-token'), r'(?i)\b(authorization|proxy-authorization|x-api-key|x-auth-token)["\']?\s*[:=]'),
    (('cookie',), r'(?i)\b(cookie|set-cookie)\s*[:=]\s*\S'),
    (('bearer',), r'\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+(?!([a-z]+|[A-Z][a-z]+)(?![A-Za-z0-9_~+=]|[./-][A-Za-z0-9._~+/=-]))[A-Za-z0-9._~+/=-]+'),
    (('basic',), r'\b[Bb][Aa][Ss][Ii][Cc]\s+(?=[A-Za-z0-9._~+/=-]*(\d|[+=_~])|(?=[A-Za-z0-9._~+/=-]{8})[A-Za-z0-9._~+/=-]*[a-z][A-Z])[A-Za-z0-9._~+/=-]{6,}'),
    (('password', 'passwd', 'token', 'secret', 'api-key', 'apikey', 'auth'), r'(?i)(?<![a-z0-9_])--?(password|passwd|token|secret|api-key|apikey|auth)\b[=\s]+\S'),
    (('--user', '-u'), r'(?i)(--user|-u)\s+\S+:\S'),
    # Looked for from the "://", so a very long line is not read again from every letter of it
    (('://',), r'(?i)(?<=[a-z0-9+.-])://(?:[^\s/@:]+(?::[^\s/@]*)?|:[^\s/@]+)@'),
)]
# A line with none of these is tried against no rule at all
TRIGGERS = tuple(sorted({word for words, _ in SECRETS for word in words} | set(NAME_HINTS)))

# Plain loops: these run for every line of a large file
def holds_any(text, words):
    low = text.casefold()
    for word in words:
        if word in low:
            return True
    return False

def secret_shape(raw):
    low = raw.casefold()
    for words, shape in SECRETS:
        for word in words:
            if word in low:
                if shape.search(raw):
                    return True
                break
    return False

# "Basic x" where x is Base64 of "name:password", however short (lib/computer-redact says the same): judged on the whole line, before a page can cut the word off it
BASIC_RUN = re.compile(r'(?i)\bbasic\s+([A-Za-z0-9+/_-]+={0,2})(?![A-Za-z0-9+/=_-])')
# A registry login kept as "auth": "..." or _auth=..., also with its value on the next line
AUTH_RUN = re.compile(r'(?i)(?<![A-Za-z0-9])_?auth["\']?\s*[:=]\s*["\']?([A-Za-z0-9+/_-]+={0,2})(?![A-Za-z0-9+/=_-])')
AUTH_OPEN = re.compile(r'(?i)(?<![A-Za-z0-9])_?auth["\']?\s*[:=]\s*(?:(?:["\']|[|>][0-9+-]{0,4})\s*)?(?:(?:#|//|/\*|<!--).*)?$')
# Comment lines may stand between such a name and its value, so they do not end the wait for it; nor do a few other lines, as those inside a block comment
AUTH_ASIDE = re.compile(r'\s*(?:#|//|/\*|\*|<!--|--|;)')
# What may stand before the value on its own line: the end of a comment, a list's dash, a quote
AUTH_LEAD = re.compile(r'(?:\s*(?:/\*.*?\*/|<!--.*?-->|\*/|-->|-(?=\s)))*\s*["\']?')
AUTH_LINES = 12

def login(run, unpadded):
    run = run.replace('-', '+').replace('_', '/')
    if unpadded and '=' not in run:
        run += '=' * (-len(run) % 4)
    bare = run.rstrip('=')
    if not re.fullmatch(r'[A-Za-z0-9+/]+', bare) or len(run) % 4 or len(run) - len(bare) > 2:
        return False
    try:
        data = base64.b64decode(run, validate=True)
    except ValueError:
        return False
    # Any encoding that keeps ASCII as it is: a login need not be UTF-8
    return base64.b64encode(data).decode() == run and b':' in data and not re.search(rb'[\x00-\x08\x0b-\x1f\x7f]', data)

def basic_credential(text):
    low = text.casefold()
    if 'basic' in low and any(login(found.group(1), False) for found in BASIC_RUN.finditer(text)):
        return True
    return 'auth' in low and any(login(found.group(1), True) for found in AUTH_RUN.finditer(text))

def auth_value(line):
    return basic_credential('auth: ' + line[AUTH_LEAD.match(line).end():])

# The same, found in many lines at once: its blanks do not run on to the next line, or a comment there would be read as part of it
AUTH_LEFT_OPEN = re.compile(AUTH_OPEN.pattern.replace(r'\s', r'[^\S\n]'), re.M)

def split_login(text):
    # An "auth": left open near the start of this stretch, with its login on a later line
    for found in AUTH_LEFT_OPEN.finditer(text[:400]):
        waiting = AUTH_LINES
        for line in text[found.end():].split('\n')[1:]:
            if not waiting:
                break
            if line.strip():
                if auth_value(line.rstrip('\r')):
                    return True
                waiting -= not AUTH_ASIDE.match(line)
    return False

# A secret written over several lines: after a line that names one, what its value leaves open is hidden to its end
ASSIGNED = re.compile(r'(?i)' + NAMES + r'["\']?\]?\s*(?::=|=>|=(?!=))')
MAPPED_AT = re.compile(r'(?i)' + NAMES + r'["\']?(?:\s{0,20}\])?\s*:(?!=)')
FLAG_AT = re.compile(r'(?i)(?<![a-z0-9_])--?(?:password|passwd|token|secret|api-key|apikey|auth)\b(?:\s*=|\s)')
CODE_LINE = re.compile(r'\s*(?:if|elif|while|for|with|else|def|class|return|except|match|case)\b')
# A value that starts on a later line: nothing, or only what opens one (asked of a value with no space around it)
NO_VALUE = re.compile(r'(?:[|>][0-9+-]{0,4}|"""|\'\'\'|["\'\x60(\[{]|\\)?\s*(?:(?:#|//).*)?$')
# A setting written at the start of its line can run on to deeper lines
SETTING = re.compile(r'(?i)^\s*(?:-\s+)?["\']?[\w.-]{0,200}' + NAMES + r'["\']?\s*[:=]')
STRING_PREFIX = re.compile(r'(?i)(?<!\w)(?:[rbfu]|rb|br|fr|rf)$')
KEYWORD = re.compile(r'(?i)password|passwd|passphrase|passcode|secret|credential|api[_-]?key|private[_-]?key|access[_-]?key|token|authorization|pass|pwd|pin|pw')
# What may follow a quote that only ends the text a name stands in, as in input("Password: ")
CLEAN_END = re.compile(r'$|[\s)\],;}+.%:|&<>\\]')

def left_open(text, quote, depth, at=0, until=None):
    """Reads on through a value: (the quote still open, how many brackets are, where it stopped). It ends at a comma or a closing bracket that is not its own. With "until", only the quotes are followed, up to there."""
    end = len(text) if until is None else until
    while at < end:
        mark = text[at]
        if quote:
            if mark == '\\':
                at += 2
            elif text.startswith(quote, at):
                at += len(quote)
                quote = None
            else:
                at += 1
            continue
        # A quote inside a word is an apostrophe, unless the word is a string's prefix
        if mark in '"\'\x60' and (at == 0 or not text[at - 1].isalnum() or STRING_PREFIX.search(text[max(0, at - 3):at])):
            quote = mark * 3 if text.startswith(mark * 3, at) else mark
            at += len(quote)
            continue
        if until is None:
            if (mark == '#' or text.startswith('//', at)) and (at == 0 or text[at - 1].isspace()):
                break
            if mark in '([{':
                depth += 1
            elif mark in ')]}':
                if not depth:
                    break
                depth -= 1
            elif mark == ',' and not depth:
                break
        at += 1
    return quote, depth, at

def indent_of(line):
    return len(line) - len(line.lstrip())

def carried_on(held, raw):
    """What one more line does to a secret being held: (whether it is part of the secret, what is held after it)."""
    if held['quote'] or held['depth']:
        quote, depth, _ = left_open(raw, held['quote'], held['depth'])
        return True, dict(held, quote=quote, depth=depth, next=raw.rstrip().endswith('\\'))
    if not raw.strip():
        return False, held
    indent = indent_of(raw)
    item = raw.lstrip().startswith('-') and indent == held['indent']
    if held['next'] or (held['deeper'] and indent > held['indent']) or (held['items'] and item):
        quote, depth, _ = left_open(raw.strip(), None, 0)
        return True, dict(held, quote=quote, depth=depth, next=raw.rstrip().endswith('\\'), items=held['items'] or (held['next'] and item))
    return False, None

def named_ends(raw):
    """Where each secret's name on a line, with its separator, ends."""
    # Each shape needs its own sign, so a line without it is not read for that shape
    ends = [found.end() for found in ASSIGNED.finditer(raw)] if '=' in raw else []
    if '-' in raw:
        ends += [found.end() for found in FLAG_AT.finditer(raw)]
    if ':' in raw and not CODE_LINE.match(raw):
        equals = raw.find('=')
        ends += [found.end() for found in MAPPED_AT.finditer(raw) if equals < 0 or found.start() < equals]
    return sorted(ends)

def opened(raw):
    """A line that names a secret: (whether it already holds part of a value that runs on, what is left to hide after it). Every name on the line counts."""
    ends = named_ends(raw)
    if not ends:
        return False, None
    quote, depth, begun = None, 0, ends[-1]
    around, followed, read_to = None, 0, 0
    for end in ends:
        if end < read_to:
            continue
        around, _, followed = left_open(raw, around, 0, followed, end)
        quote, depth, read_to = left_open(raw, around, 0, end)
        # A quote that does not end cleanly may as well open the value: read it both ways
        closer = raw.find(around, end) if around else -1
        if not (quote or depth) and closer >= 0 and not CLEAN_END.match(raw, closer + len(around)):
            quote, depth, read_to = left_open(raw, None, 0, end)
        if quote or depth:
            begun = end
            break
    empty = bool(NO_VALUE.match(raw[ends[-1]:].strip()))
    slash = raw.rstrip().endswith('\\')
    runs_on = bool(quote or depth or slash) and not NO_VALUE.match(raw[begun:].strip())
    return runs_on, {'indent': indent_of(raw), 'quote': quote, 'depth': depth, 'next': slash or (empty and not quote and not depth), 'deeper': empty or bool(SETTING.search(raw)), 'items': False}

def name_on(raw):
    """All of a hidden line that a search may match: which of the fixed words for a secret stand before its value. Nothing joined to them, so that asking again and again cannot spell a value out."""
    ends = named_ends(raw)
    return '\n'.join(found.group(0) for found in KEYWORD.finditer(raw, 0, ends[0])) if ends else ''

# A setting written as two entries of one record, as "- name: DB_PASSWORD" then "value: x", or in JSON: the value is hidden, whichever of the two comes first
PAIR_NAME = re.compile(r'(?i)(?:^\s*(?:-\s+)?|[{,]\s*)["\']?[\w-]{0,40}?(name|key|label)["\']?\s*[:=]\s*["\']?([^"\'\n,{}]{1,200})')
PAIR_VALUE = re.compile(r'(?i)(?:^\s*(?:-\s+)?|[{,]\s*)["\']?[\w-]{0,40}?value["\']?\s*[:=]')
# Lines that say nothing about where a record ends: comments, and the lines of a template
ASIDE = re.compile(r'\s*(?:#|//|/\*|\*|<!--|--(?!\S)|;|\{\{)')
# A line that opens a record of its own with a bracket
OPENS = re.compile(r'\s*(?:\},?\s*)?\{')
# Request headers that carry a login, written as such a pair
HEADER_NAME = re.compile(r'(?i)(?:(?:set-)?cookie2?|(?:proxy-)?authorization)$')
PAIR_HINTS = NAME_HINTS + ('cookie',)
# How far a record is followed from its name, each way, and how many lines are walked that way in all: past either, where the record ends is not known, so every value written as a pair is hidden
RECORD_LINES = 200
WALKED_LINES = 200000

def secret_named(word):
    word = word.strip()
    return holds_any(word, PAIR_HINTS) and (names_secret(word) or bool(HEADER_NAME.match(word)))

def secret_pair(raw):
    low = raw.casefold()
    return ('name' in low or 'key' in low or 'label' in low) and any(secret_named(found.group(2)) for found in PAIR_NAME.finditer(raw))

# A character written by its number, as \u0061 in JSON, \x61, &#97; in markup or %61 in a web address, says the letter it stands for: every rule reads the text that way too. A quote, a backslash or an
# unprintable one stays as written, and so does a sign of markup written as a reference (markup reads those itself), so strings, tags and lines end where they did
ESCAPED = re.compile(r'(?<!\\)\\+(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2}))|&#(?:[xX]0*([0-9a-fA-F]{1,6})|0*([0-9]{1,7}));?|%([0-9a-fA-F]{2})')

def spelled(text):
    if '\\' not in text and '&#' not in text and '%' not in text:
        return text
    def letter(one):
        written = one.group(0)
        number = one.group(6)
        point = int(number) if number else int(one.group(1) or one.group(2) or one.group(3) or one.group(4) or one.group(5) or one.group(7), 16)
        mark = chr(point) if point < 0x110000 else ''
        # A web address writes plain ASCII this way; a sign of markup or another "%" stays as written
        if not mark or not mark.isprintable() or mark in '"\'\\\x60' or (written[0] == '&' and mark in '<>&') or (written[0] == '%' and (point > 126 or mark in '<>&%')):
            return written
        return mark
    return ESCAPED.sub(letter, text)

# JSON, and what is written like it, is also read as what it is: brackets and strings say where a record begins and ends, never the indent, and a string is the text it decodes to
JSON_LIKE = re.compile(r'\ufeff?(?:\s|//[^\n]*\n|/\*[^*]*\*+(?:[^/*][^*]*\*+)*/)*[\[{]')
JSON_TOKEN = re.compile(r'"(?:[^"\\\n]|\\.)*\\?"?|\'(?:[^\'\\\n]|\\.)*\\?\'?|//[^\n]*|/\*|[{}\[\]:,\n]|[^\s{}\[\]:,"\'/]+|\S')
NAME_KEY = re.compile(r'(?i)[\w-]{0,40}?(?:name|key|label)')
VALUE_KEY = re.compile(r'(?i)[\w-]{0,40}?value')

def decoded(token):
    if token[0] not in '"\'':
        return token
    if len(token) > 1 and token[-1] == token[0] and '\\' not in token:
        return spelled(token[1:-1])
    try:
        return spelled(json.loads(token) if token[0] == '"' else token[1:-1])
    except ValueError:
        return spelled(token.strip('"'))

def record_lines(text):
    # The lines of each value that is a secret by its own name, or by the name written beside it in the same record
    spans = []

    def judge(members):
        # A member is [its name, first line, last line, the word it says]
        named = any(said is not None and NAME_KEY.fullmatch(key) and secret_named(said) for key, _, _, said in members)
        for key, first, last, _ in members:
            if (holds_any(key, PAIR_HINTS) and secret_named(key)) or (named and VALUE_KEY.fullmatch(key)):
                spans.append((first, last))

    # A frame is [members, the member being read, the word that may be the next name and its line, whether a value is awaited]. A value is one string or one bracket: what
    # comes after it is not part of it, so text that only looks like JSON hides no more than the value
    stack, frame, line, comments = [], [[], None, None, False], 0, True
    at = 0
    while True:
        found = JSON_TOKEN.search(text, at)
        if not found:
            break
        token, at = found.group(0), found.end()
        if token == '\n':
            line += 1
            continue
        if token.startswith('//'):
            continue
        if token == '/*':
            end = text.find('*/', at) if comments else -1
            comments = end >= 0
            if comments:
                line += text.count('\n', at, end)
                at = end + 2
            continue
        if token in ('{', '['):
            stack.append(frame)
            frame = [[], None, None, False]
        elif token in ('}', ']'):
            judge(frame[0])
            frame = stack.pop() if stack else [[], None, None, False]
            frame[2] = None
            if frame[3]:
                frame[1][2], frame[3] = line, False
        elif token == ',':
            frame[1:] = [None, None, False]
        elif token == ':':
            if frame[2]:
                frame[1] = [frame[2][0], frame[2][1], line, None]
                frame[0].append(frame[1])
                frame[2], frame[3] = None, True
        else:
            said = decoded(token)
            if frame[3]:
                frame[1][2], frame[1][3], frame[3] = line, said, False
            frame[2] = (said, line)
    # Still open where the text ends: what was read of it counts, and a bracket that is a value runs on to there
    while stack:
        judge(frame[0])
        frame = stack.pop()
        if frame[3]:
            frame[1][2] = line
    # Records inside records say the same lines many times over: each is added once
    hidden, done = set(), 0
    for first, last in sorted(spans):
        hidden.update(range(max(first, done), last + 1))
        done = max(done, last + 1)
    return hidden

def top_names(line):
    # The kinds of name written at a record's own level. One inside what is the value of a field, as "meta": {"name": "x"}, is not the next record's
    kinds, stack, fields, last, at = set(), [], 0, ' ', 0
    for found in PAIR_NAME.finditer(line):
        for mark in line[at:found.start(1)]:
            if mark in '{[':
                stack.append(last in ':=')
                fields += stack[-1]
            elif mark in '}]' and stack:
                fields -= stack.pop()
            if not mark.isspace():
                last = mark
        at = found.start(1)
        if not fields:
            kinds.add(found.group(1).lower())
    return kinds

def last_value(line):
    # Where the last value written on a line as such a pair begins: only that one can run on to later lines. One inside another's brackets is part of that one, and passed over
    end, stop = None, 0
    for found in PAIR_VALUE.finditer(line):
        if found.start() >= stop:
            end = found.end()
            stop = left_open(line, None, 0, end)[2]
            if stop >= len(line):
                break
    return end

def pair_lines(lines):
    # (the lines to hide, whether a record went on further than it is followed)
    hidden, seen, done = set(), {}, set()
    walked, lost = 0, False
    # Lines followed again that another value had hidden, and the line from which all is hidden once that has cost too much
    trodden, rest_from = 0, len(lines)

    def value_at(at, end):
        # The line of the value, and the lines it runs on to, also where the line is already hidden for another
        nonlocal trodden, rest_from
        if at in done:
            return
        done.add(at)
        hidden.add(at)
        rest = lines[at][end:]
        quote, depth, _ = left_open(rest, None, 0)
        deeper = bool(NO_VALUE.match(rest.strip()))
        indent = indent_of(lines[at])
        after = at + 1
        if not rest.strip():
            # Nothing beside it: a quoted value or a bracket on the next line is it, however far that is indented
            next_one = after
            while next_one < len(lines) and not lines[next_one].strip():
                next_one += 1
            if next_one < len(lines) and lines[next_one].lstrip()[0] in '"\'\x60[{':
                quote, depth, _ = left_open(lines[next_one].strip(), None, 0)
                hidden.update(range(after, next_one + 1))
                after = next_one + 1
        while after < rest_from and (quote or depth or (deeper and (not lines[after].strip() or indent_of(lines[after]) > indent))):
            if after in hidden:
                trodden += 1
                if trodden > WALKED_LINES:
                    hidden.update(range(after, rest_from))
                    rest_from = after
                    break
            if quote or depth:
                quote, depth, _ = left_open(lines[after], quote, depth)
            hidden.add(after)
            after += 1

    def read(at):
        # A line's indent, whether it is aside, the kinds of name at its own level and the last value written on it, and how many more brackets it opens than it closes
        if at not in seen:
            line = lines[at]
            low = line.casefold()
            names = top_names(line) if 'name' in low or 'key' in low or 'label' in low else ()
            value = last_value(line) if 'value' in low else None
            seen[at] = (indent_of(line), bool(ASIDE.match(line)), names, value, line.count('{') - line.count('}'))
        return seen[at]

    def walk(at, word, step, depth):
        # From a name, through the lines of its record one way. Brackets only ever make a record longer: while more are open than closed, a name of the same kind is one inside it
        nonlocal walked, lost
        column = len(lines[at]) - len(lines[at].lstrip(' \t-'))
        for other in range(at + step, at + step * (RECORD_LINES + 1), step):
            if not 0 <= other < len(lines):
                return
            walked += 1
            text = lines[other].strip()
            if not text:
                continue
            indent, aside, names, value, braces = read(other)
            # Going back, the item's own first line is the last of it
            first = step < 0 and text.startswith('-') and len(lines[other]) - len(lines[other].lstrip(' \t-')) == column
            if not aside:
                if indent < column and not first:
                    return
                if depth <= 0 and indent <= column and word in names and not first:
                    return
            if value is not None:
                value_at(other, value)
            if first:
                return
            depth = max(0, depth + step * braces)
        # Out of reach with more of the file still to go: the end of the record was never found
        if 0 <= at + step * (RECORD_LINES + 1) < len(lines):
            lost = True

    for at, line in enumerate(lines):
        low = line.casefold()
        if 'name' not in low and 'key' not in low and 'label' not in low:
            continue
        named = [found for found in PAIR_NAME.finditer(line) if secret_named(found.group(2))]
        if not named:
            continue
        beside = last_value(line)
        if beside is not None:
            value_at(at, beside)
        for found in (named[0], named[-1]) if len(named) > 1 else named:
            word, before, after = found.group(1).lower(), line[:found.start(1)], line[found.end():]
            walk(at, word, 1, max(0, after.count('{') - after.count('}')))
            if not line.lstrip().startswith('-') and not OPENS.match(line):
                walk(at, word, -1, max(0, before.count('}') - before.count('{')))
        if lost or walked > WALKED_LINES:
            lost = True
            for other, one in enumerate(lines):
                end = last_value(one) if 'value' in one.casefold() else None
                if end is not None:
                    value_at(other, end)
            break
    return hidden, lost

# Secrets written as markup are found in the file as a whole, never line by line: a tag or an element is one unit, and an element reaches past its line only to its own closing tag (lib/computer-redact says the same)
MARKUP_BYTES = 4000000
# The name is taken whole before anything after it is tried, so a long run that never closes is read once
MARKUP = re.compile(r'<(/?)([^\W\d][\w.:-]*)(?![\w.:-])([^<>"\']*(?:(?:"[^"<]*"|\'[^\'<]*\')[^<>"\']*)*)>')
ATTRIBUTE = re.compile(r'(?<![\w.:-])([\w.:-]+)\s*=\s*("[^"]*"|\'[^\']*\'|[^\s"\'=<>]+)')
# A closed comment; one that never closes is only text, and each try stops at the next one, so many of them stay quick
COMMENT = re.compile(r'<!--[^<-]*(?:(?:<(?!!--)|-(?!->))[^<-]*)*-->')
ENTITY = re.compile(r'(?i)&(?:(lt|#0{0,6}60|#x0{0,6}3c)|(gt|#0{0,6}62|#x0{0,6}3e)|(quot|#0{0,6}34|#x0{0,6}22));')
QUOTED = re.compile(r'=\s*(?:"[^"\n]*"|\'[^\'\n]*\')')
SECRET_WORD = re.compile(r'(?i)' + NAMES)
CAMEL = re.compile(r'(?<=[a-z])(?=[A-Z])')
ONE_WORD_LINE = re.compile(r'[^\s<]+[ \t\r]*(?=\n|\Z)')
# Past the part read whole: a secret's name in a tag, or as the word of a <key> or <name>
OPEN_TAG = re.compile(r'<(?!/)([^<>]{1,200})')
NAMING_TAG = re.compile(r'(?i)<(?:[\w.-]{0,60}:)?(?:key|name)\b[^<>]{0,200}>([^<]{1,200})')

def named_in_tags(read):
    return any(holds_any(part, NAME_HINTS) and names_secret(part) for part in OPEN_TAG.findall(read) + NAMING_TAG.findall(read))

# Parts of a web page: one of these named for a password box holds the page's words, not the password
# Elements that are a value: named by their id for a secret, their own words are it
# Elements inside such a one that carry its value
CARRIERS = ('constructor-arg', 'string', 'value')
PAGE_TAGS = ('a', 'article', 'aside', 'body', 'br', 'button', 'dialog', 'div', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'html', 'img', 'input', 'label', 'li', 'link', 'main', 'meta',
             'nav', 'ol', 'p', 'section', 'select', 'span', 'svg', 'table', 'tbody', 'td', 'textarea', 'tr', 'ul')
# What an id can name without what is inside being a setting's value: parts of a page, of a drawing or of a written work
PAGE_PARTS = frozenset(PAGE_TAGS + ('abbr', 'blockquote', 'canvas', 'caption', 'chapter', 'circle', 'defs', 'desc', 'details', 'em', 'figcaption', 'figure', 'g', 'head', 'iframe', 'legend', 'line', 'marker',
                                    'mask', 'menu', 'meter', 'noscript', 'optgroup', 'output', 'path', 'pattern', 'progress', 'rect', 'small', 'strong', 'summary', 'symbol', 'tbody', 'template',
                                    'tfoot', 'th', 'thead', 'title', 'tspan', 'use', 'video', 'audio'))
REFERENCE = re.compile(r'@\+?(?:[\w.]+:)?[a-z]+/[\w.]+|\{\{\s*[\w.]*\s*\}\}|\$\{[A-Za-z_][\w.]*\}')
EXPRESSION = re.compile(r'\{[A-Za-z_$][\w$.?]*\}')
EXPRESSIONS = re.compile(r'\{\s*[A-Za-z_$][\w$.?]*\s*\}')

def names_secret(word):
    # Also when the word is joined on in camel case, as passwordHash
    return bool(SECRET_WORD.search(word) or SECRET_WORD.search(CAMEL.sub('_', word)))

def unescaped(one):
    pad = ' ' * (len(one.group(0)) - 1)
    return pad + ('<' if one.group(1) else '>' if one.group(2) else '"')

def markup_spans(text, unclosed=None):
    # The stretches of a text that hold a secret written as markup. It is read as it is, with escaped markup read as markup, and with signs inside quoted values set aside (every place stays where it was)
    readings = [text]
    if ENTITY.search(text):
        readings.append(ENTITY.sub(unescaped, text))
    for reading in list(readings):
        plain = QUOTED.sub(lambda one: one.group(0).replace('<', '_').replace('>', '_'), reading)
        if plain != reading:
            readings.append(plain)
    ends = [found.start() for found in re.finditer('\n', text)]
    spans = []
    for reading in readings:
        spans += tag_readings(COMMENT.sub(lambda one: ' ' * len(one.group(0)), reading), ends, unclosed)
        # What was commented out is read too, on its own
        for comment in COMMENT.finditer(reading):
            at = comment.start() + 4
            inner = comment.group(0)[4:-3]
            spans += [(at + start, at + end) for start, end in tag_readings(inner, [found.start() for found in re.finditer('\n', inner)])]
    return spans

def points(value, quoted):
    # A value that only names another: a resource, a template's variable, or an expression in page code
    return bool(REFERENCE.fullmatch(value) or (not quoted and EXPRESSION.fullmatch(value.rstrip('/'))))

def tag_readings(flat, ends, unclosed=None):
    # A web page takes no notice of the case of a tag's name: where names differ in case alone, the tags are paired that way as well, and what either reading hides is hidden
    spans = tag_spans(flat, ends, unclosed)
    names = {found.group(2) for found in MARKUP.finditer(flat)}
    if len({name.lower() for name in names}) < len(names):
        spans += tag_spans(flat, ends, unclosed, True)
    return spans

def tag_spans(flat, ends, unclosed=None, any_case=False):
    # Given a set as unclosed, the elements that hold a secret and never close in this text are noted in it, as (where, name)
    tags = []
    for found in MARKUP.finditer(flat):
        kind = 'close' if found.group(1) else 'self' if found.group(3).rstrip().endswith('/') else 'open'
        tags.append((kind, found.start(), found.end(), found.group(2), found.group(3)))
    waiting, partner = {}, {}
    for at, (kind, _, _, name, _) in enumerate(tags):
        if any_case:
            name = name.lower()
        if kind == 'open':
            waiting.setdefault(name, []).append(at)
        elif kind == 'close' and waiting.get(name):
            partner[waiting[name].pop()] = at
    parent, values, around = {}, {}, []
    for at, (kind, _, _, name, _) in enumerate(tags):
        while around and partner[around[-1]] <= at:
            around.pop()
        if kind == 'close':
            continue
        parent[at] = around[-1] if around else None
        if parent[at] is not None and name.rsplit(':', 1)[-1].lower() == 'value':
            values.setdefault(parent[at], []).append(at)
        if at in partner:
            around.append(at)

    def whole(at):
        return (tags[at][1], tags[partner[at]][2] if at in partner else tags[at][2])

    # How many stretches of bare words lie before each tag
    words = [0]
    for at, tag in enumerate(tags):
        gap = flat[tag[2]:tags[at + 1][1]] if at + 1 < len(tags) else ''
        words.append(words[-1] + bool(gap.strip() and EXPRESSIONS.sub('', COMMENT.sub('', gap)).strip()))

    # How many parts of a page lie before each tag
    pages = [0]
    for tag in tags:
        pages.append(pages[-1] + (tag[3].rsplit(':', 1)[-1].lower() in PAGE_PARTS))

    spans, seen = [], set()
    # The elements named by their id for a secret, and the tags inside one
    by_id, under = set(), set()
    for at, (kind, start, end, name, attributes) in enumerate(tags):
        if kind == 'close':
            continue
        last = tags[partner[at]][2] if at in partner else None
        leaf = at in partner and partner[at] == at + 1
        inner = flat[end:tags[at + 1][1]] if leaf else ''
        one_word = len(inner.split()) == 1
        local = name.rsplit(':', 1)[-1].lower()
        written_pairs = [(found.group(1), found.group(2).strip('"\''), found.group(2)[:1] in ('"', "'")) for found in ATTRIBUTE.finditer(attributes)]
        pairs = [(written.rsplit(':', 1)[-1].lower(), written, value) for written, value, _ in written_pairs]
        literal = [(written.rsplit(':', 1)[-1].lower(), value) for written, value, quoted in written_pairs if value and not points(value, quoted)]
        # One named for a secret in camel case that holds others, as <dbPassword>: all of it is the value, unless it is a component made of parts of a page
        secret_data = last and not leaf and local not in PAGE_PARTS and names_secret(name) and (name.rsplit(':', 1)[-1][:1].islower() or pages[partner[at]] == pages[at + 1])
        # An element named for a secret, as <password>...</password>
        if SECRET_WORD.search(name):
            if last:
                spans.append((start, last))
            else:
                # Never closed: the one word written straight after it, when the tag begins its line
                line = bisect.bisect_left(ends, start)
                word = ONE_WORD_LINE.match(flat, end)
                if word and not flat[ends[line - 1] + 1 if line else 0:start].strip():
                    spans.append((start, word.end()))
            if pairs:
                spans.append((start, end))
        elif secret_data or (inner.strip() and names_secret(name)):
            spans.append((start, last))
        # A tag that carries one: password="x", or a password box with its value
        holds = any(key == 'value' and value for key, _, value in pairs)
        boxed = holds and any(key == 'type' and value.lower() == 'password' for key, _, value in pairs)
        if boxed or any(value and names_secret(written) for _, written, value in pairs):
            spans.append((start, end))
        # A tag that says it is one: key="password", with the value beside it or inside it. An id names what it is on: a value beside it is hidden, and so is all that a data element holds.
        # An id that only points at a resource names a control, so it hides a value written beside it and no more
        called = any(key in ('name', 'key') and names_secret(value) for key, _, value in pairs)
        named = any(key == 'id' and names_secret(value) for key, _, value in pairs)
        known = any(key == 'id' and names_secret(value) for key, value in literal)
        carries = any(key in ('value', 'text') for key, _ in literal)
        if parent.get(at) in by_id or parent.get(at) in under:
            under.add(at)
            if carries:
                spans.append((start, end))
            if local in CARRIERS:
                spans.append(whole(at))
        if known:
            by_id.add(at)
        if called or (named and carries):
            spans.append((start, end))
        # A part of a page or of a picture, and a component that holds no words of its own, stay readable
        part = (local in PAGE_PARTS and not (local == 'template' and leaf and inner.strip())) or (name[:1].isupper() and at in partner and words[partner[at]] == words[at])
        if last and ((called and (local not in PAGE_TAGS or one_word)) or (known and (one_word or not part))):
            spans.append((start, last))
        # A text box named for a secret holds it as its own words, however many
        text_box = local == 'textarea' and kind == 'open' and (called or named)
        if text_box:
            spans.append((start, last or len(flat)))
        if unclosed is not None and kind == 'open' and last is None and (text_box or names_secret(name) or (called and local not in PAGE_TAGS) or (known and local not in PAGE_PARTS)):
            unclosed.add((start, name))
        # A name and then its value, as <key>password</key><string>x</string>; also a <value> anywhere beside it
        if local in ('key', 'name') and leaf and names_secret(inner):
            spans.append((start, last))
            after = at + 2
            if after < len(tags) and tags[after][0] != 'close' and not flat[last:tags[after][1]].strip():
                if after in partner:
                    spans.append(whole(after))
                else:
                    value = re.compile(r'\S').search(flat, tags[after][2])
                    if value:
                        line = bisect.bisect_left(ends, value.start())
                        spans.append((tags[after][1], ends[line] if line < len(ends) else len(flat)))
                    else:
                        spans.append(whole(after))
                    if unclosed is not None and tags[after][0] == 'open':
                        unclosed.add((tags[after][1], tags[after][3]))
            holder = parent[at]
            if holder is not None and holder not in seen and tags[holder][3].rsplit(':', 1)[-1].lower() not in PAGE_TAGS:
                seen.add(holder)
                spans += [whole(one) for one in values.get(holder, [])]
    return spans

def markup_lines(data):
    # (the numbers of the lines that hold a secret written as markup, and for a file too large to read whole, the line from which each is judged alone)
    text = data[:MARKUP_BYTES].decode('utf-8', 'replace')
    ends = [found.start() for found in re.finditer('\n', text)]
    cut = len(data) > MARKUP_BYTES
    lines, crossing, lost = set(), set(), False
    plain = spelled(text)
    # Read as written and as spelled. Every rule here needs a secret's name somewhere, so a text without one is not read as markup at all
    for read in ([text] if plain == text else [text, plain]) if holds_any(plain, NAME_HINTS) else ():
        breaks = ends if read is text else [found.start() for found in re.finditer('\n', read)]
        done, unclosed = 0, set() if cut else None
        for start, end in sorted(markup_spans(read, unclosed)):
            first, last = bisect.bisect_left(breaks, start), bisect.bisect_left(breaks, max(start, end - 1))
            lines.update(range(max(first, done), last + 1))
            done = max(done, last + 1)
        crossing |= {(bisect.bisect_left(breaks, start), name) for start, name in unclosed or ()}
    if holds_any(plain, PAIR_HINTS):
        paired, lost = pair_lines(plain.split('\n'))
        lines |= paired
    recorded = set()
    if JSON_LIKE.match(text):
        if holds_any(plain, PAIR_HINTS):
            recorded = record_lines(text)
        # One too large to read whole has records nothing here follows: past that part, a value written beside a name is not shown
        lost = lost or cut
    return lines, max(0, len(ends) - 200) if cut else None, crossing, lost and cut, recorded

CROSS_TAG = re.compile(r'<(/?)([^\W\d][\w.:-]*)(?![\w.:-])([^<>]{0,2000})')

def crossing_lines(handle, opened_at):
    # Where each element that holds a secret and goes on past the part read whole closes: the stretches of lines from its first to its last, found in one reading of the file.
    # One that never closes anywhere is no element, and is judged as in a small file
    # Looked for by the name as written, and in any case, as a web page reads it
    wanted = {name.lower() for _, name in opened_at}
    any_case = {(first, (name.lower(),)) for first, name in opened_at}
    waiting, stretches, number = {}, [], 0
    handle.seek(0)
    while True:
        data = handle.readline(LINE_BYTES)
        if not data:
            return sorted(stretches)
        if b'<' in data or b'&' in data:
            read = spelled(data.decode('utf-8', 'replace'))
            if '&' in read:
                read = ENTITY.sub(unescaped, read)
            if '<!--' in read:
                read = COMMENT.sub(' ', read)
            for found in CROSS_TAG.finditer(read):
                name = found.group(2)
                if name.lower() not in wanted:
                    continue
                for key, opened in ((name, opened_at), ((name.lower(),), any_case)):
                    if found.group(1):
                        if waiting.get(key):
                            first = waiting[key].pop()
                            if (first, key) in opened:
                                stretches.append((first, number))
                    elif not found.group(3).rstrip().endswith('/'):
                        waiting.setdefault(key, []).append(number)
        if data.endswith(b'\n'):
            number += 1

# The header of an exported list of passwords: every line under it holds one
PASSWORD_LIST = re.compile(r'(?i)^\ufeff?(?:"?[\w .-]{0,40}"?[,;\t]){0,30}"?(?:login[_ ]?)?password"?(?:[,;\t]"?[\w .-]{0,40}"?){0,30}\s*$')

# In notes (not code or markup) a line that speaks of a password is hidden whole, however the value is written: the card says those lines are hidden, and no list of shapes
# finds every way of writing one down. A program keeps to the shapes above, or nothing of one about signing in could be read; it is told by its ending alone, because no look
# at a line can prove it is not a sentence. In a program named for passwords, which is read as notes, its comments are sentences and are judged as such
NOTES = ('', '.txt', '.text', '.md', '.markdown', '.csv', '.tsv', '.log', '.rtf', '.org', '.eml', '.note', '.notes')
CODE_SHAPE = re.compile(r'^\s*(?:<|//|(?:const|let|var|import|from|export|function|public|private)\b)|[;{}]\s*$|\)\s*:?\s*$|\w\(')
LINE_COMMENT = re.compile(r'\s*(?:#|//|/\*|\*|<!--|--)')
# What is run or served. Only there is a line let through for looking like code: any other file read as notes may hold a password on any line
PROGRAMS = ('.py', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.java', '.kt', '.go', '.rs', '.rb', '.php', '.c', '.h', '.cpp', '.hpp', '.cs', '.swift', '.sh', '.sql', '.html', '.vue', '.svelte')

# A tag, however a line holds it. What a line says is what stands beside its tags, and any words written inside them
ONE_TAG = r'<[/!?]?[\w:.-]+(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s"\'<>]*[^\s"\'<>/?]))*\s*[/?]?>'
TAGS_ONLY = re.compile(r'(?:' + ONE_TAG + r'[^<>\s]*\s*)+$')
EACH_TAG = re.compile(ONE_TAG)
QUOTED = re.compile(r'"([^"]*)"|\'([^\']*)\'')
HEADING_TAG = re.compile(r'(?i)\s*(?:<|&lt;)h[1-6]\b')

def words_of(raw):
    """(what a line says, whether it is a line of tags alone)"""
    flat = raw.strip().replace('&lt;', '<').replace('&gt;', '>')
    if '<' not in flat:
        return raw, False
    inside = []
    def drop(tag):
        inside.extend(value for pair in QUOTED.findall(tag.group(0)) for value in pair if len(value.split()) > 1)
        return ' '
    beside = EACH_TAG.sub(drop, flat)
    return ' '.join([*beside.split(), *inside]), bool(TAGS_ONLY.match(flat))

def of_notes(name):
    return os.path.splitext(name)[1].lower() in NOTES or bool(speaks(name))

SPEAK_HINTS = NAME_HINTS + ('otp', 'login', 'log-in')
MENTION = re.compile(r'(?i)' + NAMES + r'|(?<![a-z])otp(?![a-z])|' + '|'.join(re.escape(word) for word in (
    'api key', 'access key', 'private key', 'signing key', 'encryption key', 'master key', 'pin code', 'pass code', 'recovery code', 'backup code', 'seed phrase', 'recovery phrase',
    'one-time code', 'contraseña', 'contrasena', 'mot de passe', 'passwort', 'senha', 'كلمة المرور', 'كلمة مرور', 'كلمة السر', 'كلمة سر', 'الرقم السري', 'الرمز السري', 'باسورد', 'باسوورد')))
MENTION_HINTS = tuple(sorted(set(SPEAK_HINTS) | {'phrase', 'code', 'api key', 'contrase', 'mot de passe', 'passwort', 'senha', 'key', 'كلم', 'السري', 'باس'}))
# What may stand after the word on a line that only announces what follows it
ANNOUNCES = re.compile(r'(?i)\b(?:is|are)\b|[\s:=\-–—?.*_\x60"\'|()\[\]{}<>#]')

def speaks(raw):
    if not holds_any(raw, MENTION_HINTS):
        return None
    read = CAMEL.sub('_', raw)
    found = None
    for found in MENTION.finditer(read):
        pass
    if found is None and 'log' in read.lower():
        found = LOGIN_PAIR.search(read)
    return (read, found) if found else None

def announces(raw, read, found):
    """True when the value is not on this line: a heading, or a line that ends at the word, as "Password:" or "wifi password"."""
    if raw.lstrip().startswith('#'):
        return True
    if CODE_LINE.match(raw) or raw.rstrip().endswith(('{', '(', '[')):
        return False
    return not ANNOUNCES.sub('', read[found.end():])

def bare(raw):
    """One word on its own that is not a plain word, as a password written under its name is."""
    text = raw.strip()
    return len(text) >= 4 and len(text.split()) == 1 and ':' not in text and '=' not in text and any(letter.isalnum() for letter in text) and not text.isalpha()

def table_mark(raw):
    return '|' if raw.count('|') >= 2 else '\t' if '\t' in raw else None

# A folder called nothing but the word for a secret
SECRET_FOLDER = re.compile(r'(?i)(?:password|passwd|passphrase|passcode|secret|credential|token|api[_ -]?key|private[_ -]?key)s?')

def holds_passwords(name):
    """The file's own name speaks of passwords or keys, or a folder over it is named for them and nothing else."""
    folders, own = os.path.split(name)
    return bool(speaks(own)) or any(SECRET_FOLDER.fullmatch(folder) for folder in folders.split('/'))

def judged(handle, name):
    """Each line of a file as it may be shown, with what a search may match in it: (shown, findable). A private key block is hidden from its first line to its last, and so is a secret written over several lines."""
    in_key = False
    held = None
    withheld = False
    handle.seek(0)
    markup, alone, crossing, lost, recorded = markup_lines(handle.read(MARKUP_BYTES + 1))
    stretches = crossing_lines(handle, crossing) if crossing else []
    next_stretch, hidden_to, auth_open = 0, -1, 0
    notes, secrets_file = of_notes(name), bool(speaks(spelled(name)))
    # A program read as notes for its name (login.py): there a line that only looks like code is left to the shapes
    code = os.path.splitext(name)[1].lower() in PROGRAMS
    # A file whose name says it holds passwords: any line of it may be one, however it is written, so none is shown. A program is judged line by line
    sealed = not code and holds_passwords(spelled(name))
    # What a line that spoke of a password leaves to hide under it: the rows of its table, the lines it announced, or one word on its own
    table, under = None, None
    handle.seek(0)
    number = -1
    while True:
        data = handle.readline(LINE_BYTES)
        if not data:
            return
        long = False
        # A line too long to judge is read through: a key that begins or ends in it still counts, and after one that names a secret nothing more is shown
        piece = data.decode('utf-8', 'replace')
        named = False
        tail = ''
        while data and not data.endswith(b'\n'):
            more = handle.readline(LINE_BYTES)
            if not more:
                break
            if not long:
                long = True
                tail = piece[-300:]
                named = bool(named_ends(CAMEL.sub('-', spelled(piece))))
                for found in sorted([*KEY_BEGIN.finditer(piece), *KEY_END.finditer(piece)], key=lambda one: one.start()):
                    in_key = found.re is KEY_BEGIN
            data = more
            piece = tail + more.decode('utf-8', 'replace')
            tail = piece[-300:]
            named = named or bool(named_ends(CAMEL.sub('-', spelled(piece))))
            for found in sorted([*KEY_BEGIN.finditer(piece), *KEY_END.finditer(piece)], key=lambda one: one.start()):
                in_key = found.re is KEY_BEGIN
        number += 1
        while next_stretch < len(stretches) and stretches[next_stretch][0] <= number:
            hidden_to = max(hidden_to, stretches[next_stretch][1])
            next_stretch += 1
        if long:
            withheld = withheld or named or held is not None
            yield TOO_LONG + '\n', ''
            continue
        line = piece
        end = '\n' if line.endswith('\n') else ''
        written = line[:len(line) - len(end)]
        raw = spelled(written)
        # Past the part of a very large file that was read whole: a tag that names a secret ends what is shown
        worth = holds_any(raw, TRIGGERS)
        if (worth or holds_any(raw, ('cookie',))) and alone is not None and number >= alone and number not in markup:
            read = ENTITY.sub(unescaped, raw) if '&' in raw else raw
            if ('<' in read and named_in_tags(read)) or secret_pair(raw):
                withheld = True
        # A record that ran on past the part read whole may hold its value anywhere after it
        if lost and number >= alone and PAIR_VALUE.search(raw):
            withheld = True
        if withheld:
            yield HIDDEN + end, ''
            continue
        begins = KEY_BEGIN.search(raw)
        crossed = number <= hidden_to
        # The line after an "auth": that holds its login
        if auth_open and raw.strip():
            crossed = crossed or auth_value(raw)
            auth_open -= not AUTH_ASIDE.match(raw)
        if worth and AUTH_OPEN.search(raw):
            auth_open = AUTH_LINES
        carried = False
        if held:
            carried, held = carried_on(held, raw)
        # A name joined on in camel case, as secretKey, is read as its words as well
        words = CAMEL.sub('-', raw) if worth and not raw.islower() else raw
        if worth and (':' in raw or '=' in raw or '-' in raw) and not (held and (held['quote'] or held['depth'])):
            runs_on, found = opened(words)
            if found:
                carried = carried or runs_on
                if held:
                    found = dict(found, indent=min(found['indent'], held['indent']), next=found['next'] or held['next'], deeper=found['deeper'] or held['deeper'], items=held['items'])
                held = found
        if sealed and raw.strip():
            # Only the word that names a secret can be searched for
            first = KEYWORD.search(raw)
            yield HIDDEN + end, first.group(0) if first else ''
            continue
        said_here, tags_alone = (raw, False) if code else words_of(raw)
        follows = bool(table and table in raw)
        if not follows:
            table = None
        if under == 'block' and not raw.strip():
            under = None
        elif under and (said_here.strip() or (under not in ('next', 'bare') and raw.strip())):
            if under == 'bare':
                follows = follows or bare(said_here)
                under = None
            elif under == 'next':
                follows = True
                under = None
            else:
                follows = True
                under = 'block'
        # Where the path speaks of passwords, a word on its own that no code would write is one of them
        of_code = bool(code and not LINE_COMMENT.match(raw) and (CODE_LINE.match(raw) or CODE_SHAPE.search(raw)))
        follows = follows or (secrets_file and notes and bare(said_here) and not (code and CODE_SHAPE.search(raw)))
        judged_as, spoke = said_here, None
        if notes and not (of_code or KEY_BEGIN.search(raw) or KEY_END.search(raw)):
            spoke = speaks(said_here)
            # A tag's own name may be what speaks of it, beside words that do not
            if not spoke and not tags_alone:
                judged_as, spoke = raw, speaks(raw)
        if spoke:
            table = table_mark(raw) or table
            # Under a heading, everything up to a blank line; under a line that ends at the word, the line after it
            if under != 'block':
                heading = judged_as.lstrip().startswith('#') or (not code and HEADING_TAG.match(raw))
                under = ('heading' if heading else 'next') if announces(judged_as, *spoke) else 'bare'
        if begins or in_key:
            in_key = not KEY_END.search(raw, begins.end() if begins else 0)
            yield HIDDEN + end, ''
        elif carried or crossed or number in markup:
            yield HIDDEN + end, ''
        elif worth and (basic_credential(raw) or secret_shape(raw) or (words != raw and secret_shape(words)) or (written != raw and secret_shape(written))):
            yield HIDDEN + end, name_on(words)
        elif spoke:
            # Only the word itself can be searched for: nothing of what stands beside it
            first = KEYWORD.search(raw)
            yield HIDDEN + end, first.group(0) if first else ''
        elif follows or number in recorded:
            yield HIDDEN + end, ''
        else:
            yield written + end, written
        if number == 0 and worth and (',' in raw or ';' in raw or '\t' in raw) and PASSWORD_LIST.match(raw):
            withheld = True

# Whether a file mentions a password or key at all, whether or not a line of it would be hidden: each sign is looked for as plain bytes first (quick on a very large file),
# then judged where it stands
def said(shape):
    return lambda text: bool(shape.search(text) or shape.search(CAMEL.sub('_', text)))

def shaped(word):
    shapes = [shape for words, shape in SECRETS if word in words]
    return lambda text: any(shape.search(text) for shape in shapes)

NAMED = said(SECRET_WORD)
SIGNS = [(word, NAMED) for word in ('password', 'passwd', 'passphrase', 'passcode', 'secret', 'credential', 'key', 'token', 'authorization', 'auth_config', 'auth-config', 'authconfig', 'docker', 'pass', 'pwd', 'pin', 'pw')]
SIGNS += [(word, shaped(word)) for word in sorted({word for words, _ in SECRETS for word in words})]
SIGNS += [(word, basic_credential) for word in ('basic', 'auth')]
SIGNS += [('auth', split_login)]
SIGNS += [('-----begin', lambda text: bool(KEY_BEGIN.search(text)))]
# A login header written as a name and a value on their own lines or entries
SIGNS += [('cookie', lambda text: any(secret_pair(line) for line in text.split('\n')))]
# Said in words rather than as a setting's name, also in Arabic
OTP = re.compile(r'(?i)(?<![a-z])otp(?![a-z])')
# "login: name / x"
LOGIN_PAIR = re.compile(r'(?i)(?<![a-z])log-?in["\']?\s{0,20}[:=]\s{0,20}[^\s/]{1,80}\s{0,5}/\s{0,5}\S')
SIGNS += [('otp', said(OTP)), ('login', lambda text: bool(LOGIN_PAIR.search(text)))]
IN_WORDS = ('api key', 'access key', 'private key', 'signing key', 'encryption key', 'master key', 'pin code', 'pass code',
            'recovery code', 'backup code', 'seed phrase', 'recovery phrase', 'one-time code', 'contraseña', 'contrasena', 'mot de passe', 'passwort', 'senha',
            'كلمة المرور', 'كلمة مرور', 'كلمة السر', 'كلمة سر', 'الرقم السري', 'الرمز السري', 'باسورد', 'باسوورد')
SIGNS += [(word, lambda text: True) for word in IN_WORDS]
SPOKEN = len(IN_WORDS)
MENTION_SECONDS = 5
# How much of the piece before is read again, so a sign across two pieces is still whole: longer than the longest shape
CARRIED = 4500

def whole_word(piece, at, step):
    """Moves a cut on until it splits no word, so a cut never makes a word look as if it ended there."""
    left = 200
    while left and 0 < at < len(piece) and (piece[at - 1:at + 1].isalnum()):
        at += step
        left -= 1
    return at

# Letters the patterns read as another letter whatever the case, one for one, so a place in the folded text is the same place in the text
FOLDED = str.maketrans({'\u0130': 'i', '\u0131': 'i', '\u017f': 's', '\u212a': 'k'})

def folded(text):
    return text.translate(FOLDED).lower()

# What needs more after it than a window may hold, as a login before the "@" of an address: a window that ends inside one is taken to mention a password
CUT_SHORT = {word: re.compile(shape) for word, shape in (
    ('://', r'://[^\s/]*\Z'),
    ('--user', r'(?i)--user\s+[^\s:]*\Z'),
    ('-u', r'(?i)-u\s+[^\s:]*\Z'),
    ('basic', r'(?i)\bbasic\s+[A-Za-z0-9+/_=-]*\Z'),
    ('auth', r'(?i)(?<![A-Za-z0-9])_?auth["\']?\s*[:=]\s*["\']?[A-Za-z0-9+/_=-]*\Z'),
)}

def mentions(handle, relative):
    """True when the file's name or content speaks of a password or key. Also true when that could not be checked in time: it then stays closed."""
    until = time.time() + MENTION_SECONDS
    handle.seek(0)
    relative = spelled(relative)
    if any(judge(relative) for _, judge in SIGNS if judge is NAMED) or any(word in folded(relative) for word, judge in SIGNS[-SPOKEN:]):
        return True
    # Read as text, not bytes: only then is a capital outside English the same letter as its small one
    decoder = codecs.getincrementaldecoder('utf-8')('replace')
    piece = spelled(decoder.decode(handle.read(1048576)))
    begun = 0
    tried = 0
    # Stretches already judged harmless: a large file says the same things over and over
    harmless = set()
    while True:
        data = handle.read(1048576)
        more = decoder.decode(data, not data)
        # What stands near the end of a piece is judged with the next one, which carries it over whole
        ends = len(piece) - CARRIED + 200 if data else len(piece)
        low = folded(piece)
        for number, (word, judge) in enumerate(SIGNS):
            # A name is told by the few letters around it; a shape needs what follows it
            before, after = (60, 40) if judge is NAMED else (120, 4200 if word == 'eyj' or judge is split_login else 200)
            at = low.find(word, begun)
            while 0 <= at < ends:
                stop = whole_word(piece, min(len(piece), at + len(word) + after), 1)
                window = piece[whole_word(piece, max(0, at - before), -1):stop]
                if stop < len(piece) and word in CUT_SHORT and CUT_SHORT[word].search(window):
                    return True
                if (number, window) not in harmless:
                    if judge(window):
                        return True
                    if len(harmless) < 4000:
                        harmless.add((number, window))
                tried += 1
                if tried % 2000 == 0 and time.time() > until:
                    return True
                at = low.find(word, at + len(word))
        if not data:
            return False
        if time.time() > until:
            return True
        piece = spelled(piece[-CARRIED:] + more)
        begun = 200

def snapshot(handle):
    """A copy of a file and the fingerprint of that very copy, so what is shown is what the fingerprint names. None when it grew past what is checked."""
    copy = tempfile.SpooledTemporaryFile(max_size=8388608)
    total = hashlib.sha256()
    size = 0
    handle.seek(0)
    for piece in iter(lambda: handle.read(1048576), b''):
        size += len(piece)
        if size > CHECKED_BYTES:
            return None, None
        total.update(piece)
        copy.write(piece)
    copy.seek(0)
    return copy, total.hexdigest()

def open_folder(real):
    """Opens a folder the way it was checked: one step at a time from home, following no link that was put in the way since."""
    folder = os.open(HOME, os.O_RDONLY | os.O_DIRECTORY)
    for part in [] if real == HOME else os.path.relpath(real, HOME).split(os.sep):
        try:
            inner = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=folder)
        finally:
            os.close(folder)
        folder = inner
    return folder

def open_inside(real):
    """Opens a file the same way."""
    folder = open_folder(os.path.dirname(real))
    try:
        return os.open(os.path.basename(real), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    finally:
        os.close(folder)

def inside(relative):
    real = os.path.realpath(os.path.join(HOME, relative or '.'))
    if real == HOME:
        return real
    if not real.startswith(HOME + os.sep):
        return None
    if any(part.startswith('.') for part in os.path.relpath(real, HOME).split(os.sep)):
        return None
    return real

def only_name(info):
    # A file that may be looked at: an ordinary one, with this as its only name
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1

# How far down a folder tree is gone: each step down holds a folder open and a level of the walk, so a tree made very deep would end the walk with no answer
WALK_DEPTH = 64

def walk(base, state):
    seen = 0
    # The folder asked for is opened the checked way, and each one under it from the one above: a link put in the way is not followed
    try:
        top = open_folder(base)
    except OSError:
        return
    try:
        for root, dirs, files, here in os.fwalk('.', dir_fd=top, follow_symlinks=False):
            # Asked at every folder, so that folders with no file in them are counted against the time too
            if time.time() > UNTIL:
                state['cut'] = True
                return
            dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in SKIP)
            if dirs and root.count(os.sep) >= WALK_DEPTH:
                dirs[:] = []
                state['cut'] = True
            for name in files:
                seen += 1
                if seen > 50000 or time.time() > UNTIL:
                    state['cut'] = True
                    return
                if name.startswith('.'):
                    continue
                full = os.path.normpath(os.path.join(base, root, name))
                try:
                    info = os.stat(name, dir_fd=here, follow_symlinks=False)
                except OSError:
                    continue
                if only_name(info):
                    yield full, os.path.relpath(full, HOME), info
    finally:
        os.close(top)

def clean(text):
    return text.encode('utf-8', 'replace').decode('utf-8')

MEDIA = ('.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus', '.mp4', '.mov', '.webm', '.mkv')
BITRATES = {3: (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320), 2: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)}
RATES = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000), 0: (11025, 12000, 8000)}

def mp3_seconds(data):
    at = 0
    if data[:3] == b'ID3' and len(data) > 10:
        at = 10 + ((data[6] & 127) << 21 | (data[7] & 127) << 14 | (data[8] & 127) << 7 | (data[9] & 127))
    total = 0.0
    frames = 0
    while at + 4 <= len(data):
        version = (data[at + 1] >> 3) & 3
        index = data[at + 2] >> 4
        rate_index = (data[at + 2] >> 2) & 3
        if data[at] != 255 or (data[at + 1] & 224) != 224 or version == 1 or (data[at + 1] >> 1) & 3 != 1 or index in (0, 15) or rate_index == 3:
            at += 1
            continue
        rate = RATES[version][rate_index]
        total += (1152 if version == 3 else 576) / rate
        frames += 1
        at += (144 if version == 3 else 72) * BITRATES[3 if version == 3 else 2][index] * 1000 // rate + ((data[at + 2] >> 1) & 1)
    return total if frames > 3 else None

def seconds_of(handle, path, size):
    name = path.lower()
    if not name.endswith(MEDIA) or time.time() > UNTIL:
        return None
    try:
        if shutil.which('ffprobe'):
            done = subprocess.run(['ffprobe', '-v', 'error', '-protocol_whitelist', 'file', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', '/proc/self/fd/%d' % handle.fileno()], capture_output=True, text=True, timeout=3, pass_fds=(handle.fileno(),))
            if done.returncode == 0:
                return round(float(done.stdout.strip()), 1)
        if name.endswith('.wav'):
            handle.seek(0)
            with wave.open(handle, 'rb') as sound:
                return round(sound.getnframes() / sound.getframerate(), 1)
        if name.endswith('.mp3') and size <= 30000000:
            handle.seek(0)
            found = mp3_seconds(handle.read())
            return None if found is None else round(found, 1)
    except Exception:
        return None
    return None

def sha_of(handle):
    total = hashlib.sha256()
    handle.seek(0)
    for piece in iter(lambda: handle.read(1048576), b''):
        total.update(piece)
    return total.hexdigest()

def files(path, query, limit):
    base = inside(path)
    if base is None or not os.path.isdir(base):
        return {'missing': True}
    want = (query or '').lower()
    state = {'cut': False}
    found = []
    total = 0
    for full, relative, info in walk(base, state):
        if want and want not in relative.lower():
            continue
        total += info.st_size
        found.append((info.st_mtime, info.st_size, clean(relative)))
    found.sort(reverse=True)
    items = [{'path': r, 'bytes': s, 'modifiedAt': int(m)} for m, s, r in found[:limit]]
    return {'items': items, 'count': len(found), 'bytes': total, 'more': len(found) > limit or state['cut']}

def read(path, offset):
    real = inside(path)
    if real is None or real == HOME or not os.path.exists(real):
        return {'missing': True}
    if os.path.isdir(real):
        return {'folder': True, 'listing': files(path, None, 100)}
    try:
        descriptor = open_inside(real)
    except OSError:
        return {'missing': True}
    with os.fdopen(descriptor, 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not only_name(info):
            return {'missing': True}
        out = {'bytes': info.st_size, 'modifiedAt': int(info.st_mtime)}
        if KEY_FILE.search(os.path.basename(real)):
            out['withheld'] = True
            return out
        length = seconds_of(handle, real, info.st_size)
        if length is not None:
            out['seconds'] = length
        handle.seek(0)
        head = handle.read(8192)
        if b'\0' in head or real.lower().endswith(MEDIA):
            if info.st_size <= CHECKED_BYTES:
                out['sha256'] = sha_of(handle)
            out['binary'] = True
            return out
        copy, digest = snapshot(handle) if info.st_size <= CHECKED_BYTES else (None, None)
        if copy is None:
            out['tooBig'] = True
            return out
        out['sha256'] = digest
        relative = clean(os.path.relpath(real, HOME))
        if (relative, digest) not in ALLOWED and mentions(copy, relative):
            out['needsYes'] = True
            out['canonical'] = relative
            return out
        # Positions are counted in the text as it may be shown, and a page ends where a line does
        start = max(0, int(offset or 0))
        at = 0
        took = 0
        page = []
        following = None
        last = ''
        for count, (shown, _) in enumerate(judged(copy, relative)):
            if not count % 1000 and time.time() > STOP_AT:
                page.append(CUT + '\n')
                break
            if shown.startswith(HIDDEN) and last.startswith(HIDDEN):
                continue
            last = shown
            end = at + len(shown)
            if end > start:
                piece = shown[max(0, start - at):]
                if took + len(piece) > READ_CHARS:
                    if took:
                        following = at
                    else:
                        page.append(piece[:READ_CHARS])
                        following = max(at, start) + READ_CHARS
                    break
                page.append(piece)
                took += len(piece)
            at = end
        out['offset'] = start
        out['next'] = following
        out['text'] = ''.join(page)
        return out

def search(query, path):
    base = inside(path)
    want = (query or '').lower()
    if base is None or not os.path.isdir(base) or not want:
        return {'missing': True}
    state = {'cut': False}
    matches = []
    closed = []
    for full, relative, info in walk(base, state):
        if time.time() > STOP_AT:
            state['cut'] = True
            break
        if info.st_size > 2000000 or KEY_FILE.search(os.path.basename(full)):
            continue
        try:
            with os.fdopen(open_inside(full), 'rb') as handle:
                opened_as = os.fstat(handle.fileno())
                if not only_name(opened_as) or opened_as.st_size > 2000000:
                    continue
                data = handle.read(2000001)
        except OSError:
            continue
        if len(data) > 2000000 or b'\0' in data[:8192]:
            continue
        copy = io.BytesIO(data)
        digest = hashlib.sha256(data).hexdigest()
        name = clean(relative)
        if (name, digest) not in ALLOWED and mentions(copy, name):
            # Not quoted. It is named only when what the search could have shown of it holds the words, so hidden lines answer nothing
            if len(closed) < CLOSED_MAX and any(want in findable.lower() for _, findable in judged(copy, name)):
                closed.append({'path': name, 'sha256': digest})
            continue
        for number, (shown, findable) in enumerate(judged(copy, name), 1):
            found = findable.lower().find(want)
            if found < 0:
                continue
            text = shown.rstrip('\n')
            if text != HIDDEN:
                text = text[max(0, found - 100):found + 140]
            matches.append({'path': name, 'line': number, 'text': text})
            if len(matches) >= MATCHES:
                return {'matches': matches, 'more': True, 'closed': closed}
    return {'matches': matches, 'more': state['cut'], 'closed': closed}

def text_of(path):
    try:
        with open(path, 'r', errors='replace') as handle:
            return handle.read()
    except OSError:
        return ''

def version_of(command):
    if not shutil.which(command):
        return None
    try:
        done = subprocess.run([command, '--version'], capture_output=True, text=True, timeout=3)
        return (done.stdout or done.stderr).strip().split('\n')[0][:80] or None
    except Exception:
        return None

def added_packages():
    built = set(text_of('/usr/local/share/universe/manual-packages.txt').split())
    if not built:
        return None
    try:
        done = subprocess.run(['apt-mark', 'showmanual'], capture_output=True, text=True, timeout=5)
    except Exception:
        return None
    if done.returncode != 0:
        return None
    return sorted(set(done.stdout.split()) - built)[:150]

def python_packages():
    names = []
    for folder in glob.glob(os.path.join(HOME, '.local/lib/python*/site-packages/*.dist-info')):
        parts = os.path.basename(folder)[:-len('.dist-info')].rsplit('-', 1)
        names.append(' '.join(parts))
    return sorted(set(names))[:150]

def node_packages():
    names = []
    for root in ('.npm-global/lib/node_modules', '.local/lib/node_modules', 'node_modules'):
        base = os.path.join(HOME, root)
        try:
            entries = os.listdir(base)
        except OSError:
            continue
        for entry in entries:
            if entry.startswith('.'):
                continue
            if entry.startswith('@'):
                try:
                    names.extend(entry + '/' + inner for inner in os.listdir(os.path.join(base, entry)))
                except OSError:
                    pass
            else:
                names.append(entry)
    return sorted(set(names))[:150]

def running():
    counts = {}
    mine = os.getuid()
    for folder in glob.glob('/proc/[0-9]*'):
        if folder == '/proc/' + str(os.getpid()):
            continue
        try:
            if os.stat(folder).st_uid != mine:
                continue
        except OSError:
            continue
        name = text_of(folder + '/comm').strip()
        if name:
            counts[name] = counts.get(name, 0) + 1
    return [{'name': n, 'count': c} for n, c in sorted(counts.items())][:60]

def system():
    release = {}
    for line in text_of('/etc/os-release').split('\n'):
        key, _, value = line.partition('=')
        release[key] = value.strip().strip('"')
    state = {'cut': False}
    count = 0
    used = 0
    media = []
    for full, relative, info in walk(HOME, state):
        count += 1
        used += info.st_size
        if relative.lower().endswith(MEDIA):
            media.append((info.st_mtime, info.st_size, full, clean(relative)))
    media.sort(reverse=True)
    lengths = []
    for changed, size, full, relative in media[:30]:
        try:
            with os.fdopen(open_inside(full), 'rb') as handle:
                # Asked again of what was opened: the name may stand for another file since it was listed
                length = seconds_of(handle, full, size) if only_name(os.fstat(handle.fileno())) else None
        except OSError:
            continue
        if length is not None:
            lengths.append({'path': relative, 'bytes': size, 'seconds': length, 'modifiedAt': int(changed)})
    tools = {name: version_of(name) for name in ('chromium', 'python3', 'node', 'git', 'ffmpeg')}
    return {
        'os': release.get('PRETTY_NAME') or 'Linux',
        'homeFiles': count,
        'homeBytes': used,
        'homeCounted': not state['cut'],
        'programs': running(),
        'media': lengths,
        'tools': {k: v for k, v in tools.items() if v},
        'added': {'system': added_packages(), 'python': python_packages(), 'node': node_packages()},
    }

verb = ask.get('verb')
if verb == 'system':
    answer = system()
elif verb == 'files':
    answer = files(ask.get('path'), ask.get('query'), LISTED)
elif verb == 'read':
    answer = read(ask.get('path'), ask.get('offset'))
elif verb == 'search':
    answer = search(ask.get('query'), ask.get('path'))
else:
    answer = {'missing': True}
print('universe-look ' + json.dumps(answer))
`;

/** The command for one look. Both the program and what is asked travel as base64, so no word of the person's or the model's ever reaches the shell as words. `timeout` ends a look that hangs on the machine itself. */
let packed: string | null = null;

export function lookCommand(ask: LookAsk): string {
  // Compressed: the whole command is one argument of a shell, which Linux limits to 128 KB
  packed ??= gzipSync(Buffer.from(LOOK_SCRIPT, 'utf8')).toString('base64');
  const asked = Buffer.from(JSON.stringify(ask), 'utf8').toString('base64');
  return `printf %s '${packed}' | base64 -d | gzip -d | timeout 15 python3 -I - '${asked}'`;
}

/** The one line the program answers with; null for anything else (nothing from the machine is trusted as it comes). */
export function parseLookAnswer(stdout: string): Record<string, unknown> | null {
  const line = stdout.split('\n').find((one) => one.startsWith('universe-look '));
  if (!line) return null;
  try {
    const value: unknown = JSON.parse(line.slice('universe-look '.length));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const LINE_MAX = 120;
const LIST_MAX = 150;

/** One name the computer gave (a program, a package, a version): on one line, short. Null for anything that is not words. */
const word = (value: unknown, max: number = LINE_MAX): string | null => {
  if (typeof value !== 'string') return null;
  const one = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
  return one ? Array.from(one).slice(0, max).join('') : null;
};
const words = (value: unknown): string[] | null => (Array.isArray(value) ? value.map((one) => word(one)).filter((one): one is string => one !== null).slice(0, LIST_MAX) : null);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** What is on a computer besides its files, as the computer said it. */
export interface Inventory {
  os: string;
  homeFiles: number;
  homeBytes: number;
  /** False when the home folder was too big to count whole: the two numbers are then a floor. */
  homeCounted: boolean;
  programs: { name: string; count: number }[];
  tools: Record<string, string>;
  /** Software added since the computer was made. `system` is null when it could not be told. */
  added: { system: string[] | null; python: string[]; node: string[] };
  /** How long the newest sound and video files play, in seconds. `modifiedAt` (seconds) is when the measured file was last changed. */
  media: { path: string; bytes: number; seconds: number; modifiedAt: number }[];
  takenAt: string;
}

/** The inventory out of what the program answered (or out of what was kept), every field checked; null when it is none. */
export function inventoryFrom(value: unknown, takenAt?: Date): Inventory | null {
  const one = record(value);
  const os = word(one.os);
  const at = takenAt ? takenAt.toISOString() : word(one.takenAt);
  if (!os || !at) return null;
  const added = record(one.added);
  const tools: Record<string, string> = {};
  for (const [name, version] of Object.entries(record(one.tools)).slice(0, 10)) {
    const told = word(version);
    if (told) tools[name] = told;
  }
  return {
    os,
    homeFiles: count(one.homeFiles),
    homeBytes: count(one.homeBytes),
    homeCounted: one.homeCounted !== false,
    programs: (Array.isArray(one.programs) ? one.programs : []).slice(0, 60).flatMap((program) => {
      const name = word(record(program).name, 40);
      return name ? [{ name, count: count(record(program).count) }] : [];
    }),
    tools,
    added: { system: words(added.system), python: words(added.python) ?? [], node: words(added.node) ?? [] },
    media: (Array.isArray(one.media) ? one.media : []).slice(0, 30).flatMap((entry) => {
      const { path, bytes, seconds, modifiedAt } = record(entry);
      return typeof path === 'string' && path.length <= 300 && typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? [{ path, bytes: count(bytes), seconds, modifiedAt: count(modifiedAt) }] : [];
    }),
    takenAt: at,
  };
}

/** The inventory kept with a computer's list of files (`brick_computers.files_list`, key `inventory`): taken when its last job ended. */
export function keptInventory(filesList: unknown): Inventory | null {
  return inventoryFrom(record(filesList).inventory);
}

/**
 * Takes the inventory of a computer a job has just left, before it rests, so the Brick can still say what is on it while it sleeps. Best effort and short:
 * null when it could not be taken (the one from before then stays). The caller holds the machine awake.
 */
export async function takeInventory(run: (command: string) => Promise<{ exitCode: number; stdout: string; truncated: boolean }>, now: Date): Promise<Inventory | null> {
  try {
    const done = await run(lookCommand({ verb: 'system' }));
    if (done.exitCode !== 0 || done.truncated) return null;
    const answer = parseLookAnswer(done.stdout);
    return answer ? inventoryFrom(answer, now) : null;
  } catch (error) {
    console.error('[Computer] Could not take the inventory of a computer:', error instanceof Error ? error.message : 'unknown');
    reportFailure('lib/computer-look-script', '[Computer] Could not take the inventory of a computer', error);
    return null;
  }
}
