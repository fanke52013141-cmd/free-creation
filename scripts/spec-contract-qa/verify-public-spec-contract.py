"""Independent, offline-after-checkout QA of the public repository's spec checker."""
import argparse
import hashlib
import json
import os
import platform
import re
import subprocess
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

E = '4c94de68e72983c160ac92f7f883b9f6c4d864db'
TREE = 'bced3f43f5d39dd00daf73d68fbdfe9ae574d48a'
P = 'c2f15fc66c37fa2a614b404336c492abbe4c6f08'
START = 'b639c03e91f28d7ee3113e14dffed3291a3b8987'
ANCHOR = '7bd85f6fcac3c97f111c35601c3564f141177ee8'
SPEC = 'AGENT_ACCESS_SPEC.md'
INVENTORY = 'docs/spec-inventory.json'
HIST = 'docs/NODE_UI_SPEC.md'
SYNTH = 'docs/qa-synthetic-governance-active-note.md'
FILES = ['.github/workflows/public-spec-contract.yml', 'scripts/spec-contract-qa/verify-public-spec-contract.py']
ENV = dict(os.environ, GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_NO_LAZY_FETCH='1',
           GIT_TERMINAL_PROMPT='0', GIT_ALLOW_PROTOCOL='file', GIT_PAGER='cat', NO_COLOR='1')
SHA = lambda b: hashlib.sha256(b).hexdigest()


def need(condition, label):
    if not condition:
        raise RuntimeError(label)


def run(root, *args, input_data=None, check=True, env=ENV):
    p = subprocess.run(args, cwd=root, input=input_data, capture_output=True, env=env, timeout=600)
    if check and p.returncode:
        raise RuntimeError('command failed (%s): %s' % (p.returncode, args[0:3]))
    return p


def git(root, *args):
    return run(root, 'git', '-c', 'core.longpaths=true', *args).stdout.decode('utf8').strip()


def testgit(root, *args):
    return run(root, 'git', *args, check=False).returncode


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n', encoding='utf8')


@contextmanager
def replace_bytes(root, rel, original, changed):
    path = root / rel
    if original is None:
        need(not path.exists(), 'fixture already exists')
    else:
        need(path.read_bytes() == original, 'unexpected fixture bytes')
    try:
        path.write_bytes(changed)
        yield
    finally:
        if original is None:
            path.unlink()
        else:
            path.write_bytes(original)


def replace_one(root, rel, before, after):
    buf = (root / rel).read_bytes()
    a, b = before.encode(), after.encode()
    need(buf.count(a) == 1, 'fixture precondition: ' + rel)
    return replace_bytes(root, rel, buf, buf.replace(a, b, 1))


def require_source(root):
    need(git(root, 'rev-parse', 'HEAD') == E and git(root, 'rev-parse', 'HEAD^{tree}') == TREE
         and not git(root, 'status', '--porcelain'), 'wrong checkout or dirty product')


def repo_active(root, rev):
    files = git(root, '-c', 'core.quotepath=false', 'grep', '-Il', '-E',
                '^(> )?status: active( +#.*)?$', rev, '--', '*.md').splitlines()
    out = []
    for f in files:
        path = f.split(':', 1)[1]
        if not (path.startswith('docs/') or '/' not in path):
            continue
        first = git(root, 'show', rev + ':' + path).splitlines()[:12]
        if any(re.fullmatch(r'(> )?status: active( +#.*)?', line) for line in first):
            out.append(path)
    return sorted(out)


def main(qa, work, report, native):
    need(not sys_optimized(), 'run without python optimization')
    if native:
        need(os.name == 'nt' and platform.system() == 'Windows' and os.environ.get('RUNNER_OS') == 'Windows',
             'native evidence requires Windows')
    q = git(qa, 'rev-parse', 'HEAD')
    need(git(qa, 'show', '-s', '--format=%P', q) == E, 'wrong QA parent')
    need(git(qa, 'diff', '--name-only', E, q).splitlines() == FILES and
         not git(qa, 'status', '--porcelain'), 'wrong QA scope')
    report.mkdir(parents=True, exist_ok=False)
    meta = {'qa': q, 'product': E, 'tree': TREE, 'parent': P, 'host': platform.system(),
            'node': run(qa, 'node', '--version').stdout.decode().strip(), 'git': git(qa, '--version'),
            'nativeWindows': native, 'controls': [], 'runs': []}
    record = lambda: write_json(report / 'product-observations.json', meta)
    def mark(label):
        meta['controls'].append(label)
        record()
    record()
    product = work / 'e'
    git(work, 'clone', '-q', '--no-checkout', '--shared', str(qa), str(product))
    git(product, 'checkout', '-q', '-b', 'spec-fixture', E)
    require_source(product)
    need(git(product, 'rev-parse', '--is-shallow-repository') == 'false' and
         git(product, 'rev-list', '--count', E) == '1021' and testgit(product, 'merge-base', '--is-ancestor', ANCHOR, E) == 0,
         'full-history precondition')
    clock = work / 'qa-clock.cjs'
    clock.write_text("const R=Date,t=R.parse(process.env.QA_CLOCK+'T12:00:00Z');if(!Number.isFinite(t))throw Error('clock');"
                     "global.Date=class extends R{constructor(...a){if(a.length)super(...a);else super(t)}static now(){return t}}", encoding='utf8')
    def probe(name, expected, *, date='2027-01-01', root=product, path=None, message=None):
        proc = run(root, 'node', '--require', str(clock), 'scripts/check-specs.mjs', '--list',
                   check=False, env=dict(ENV, QA_CLOCK=date))
        x = json.loads(proc.stdout)
        (report / (name + '.stdout.json')).write_bytes(proc.stdout)
        (report / (name + '.stderr.txt')).write_bytes(proc.stderr)
        meta['runs'].append({'name': name, 'exit': proc.returncode, 'expectedExit': expected,
                             'utcFixture': date, 'errors': len(x['errors']), 'warnings': len(x['warnings']),
                             'stdoutSha256': SHA(proc.stdout), 'stderrSha256': SHA(proc.stderr)})
        record()
        need(proc.returncode == expected, name + ': wrong exit')
        if expected == 0:
            need(not x['errors'], name + ': errors in clean control')
        if path and message:
            need(any(i['path'] == path and message in i['message'] for i in x['errors']), name + ': diagnostic absent')
        return x
    row = lambda x: next(r for r in x['rows'] if r['path'] == SPEC)
    base = probe('clean', 0)
    need(not base['shallow'] and row(base)['baselineStatus'] == 'reachable' and any(w['path'] == HIST and
         'historical 仅警告' in w['message'] for w in base['warnings']), 'historical warning not seen')
    mark('historical-age-warning')
    with replace_one(product, SPEC, '> status: active', '> note: absent'):
        probe('missing-status', 1, path=SPEC, message='缺少合法的 status')
    mark('missing-active-status')
    with replace_one(product, SPEC, 'last-verified: 2026-12-29', 'last-verified: 2026-02-30'):
        probe('impossible-date', 1, path=SPEC, message='缺少合法的 last-verified')
    mark('impossible-date')
    probe('future-date', 1, date='2026-12-28', path=SPEC, message='缺少合法的 last-verified')
    mark('future-date')
    probe('age-15', 1, date='2027-01-13', path=SPEC, message='距上次验证超过 14 天')
    mark('age-15')
    probe('age-14', 0, date='2027-01-12')
    mark('age-14')
    invalid = 'f' * 40
    need(testgit(product, 'cat-file', '-e', invalid + '^{commit}') != 0, 'control SHA unexpectedly exists')
    with replace_one(product, SPEC, 'baseline-commit: ' + ANCHOR, 'baseline-commit: ' + invalid):
        result = probe('missing-commit', 1, path=SPEC, message='baseline-commit 无法解析')
        need(not result['shallow'] and row(result)['baselineStatus'] == 'unreachable', 'unreachable not distinguished')
    mark('absent-commit')
    foreign = run(product, 'git', '-c', 'user.name=Synthetic QA', '-c', 'user.email=synthetic@example.invalid',
                  'commit-tree', TREE, input_data=b'QA-only isolated commit; never published\n').stdout.decode().strip()
    need(testgit(product, 'cat-file', '-e', foreign + '^{commit}') == 0 and
         testgit(product, 'merge-base', '--is-ancestor', foreign, E) == 1, 'outside-history precondition')
    with replace_one(product, SPEC, 'baseline-commit: ' + ANCHOR, 'baseline-commit: ' + foreign):
        x = probe('outside-history', 1, path=SPEC, message='不在当前候选历史')
        need(not x['shallow'] and row(x)['baselineStatus'] == 'outside-history', 'outside history')
    for cached in (False, True):
        # Separate real depth-one repositories. Always fetch only from the local fixture.
        with TemporaryDirectory(dir=work) as tmp:
            shallow = Path(tmp) / 's'
            git(work, 'clone', '-q', '--no-tags', '--depth=1', '--single-branch', '--branch', 'spec-fixture',
                product.as_uri(), str(shallow))
            if cached:
                git(shallow, 'fetch', '-q', '--depth=1', '--no-tags', 'origin', ANCHOR, P)
            require_source(shallow)
            need(git(shallow, 'rev-parse', '--is-shallow-repository') == 'true' and
                 git(shallow, 'rev-list', '--count', E) == '1' and
                 (testgit(shallow, 'cat-file', '-e', ANCHOR + '^{commit}') == 0) == cached,
                 'depth-one precondition')
            if cached:
                need(testgit(shallow, 'merge-base', '--is-ancestor', ANCHOR, E) == 1, 'unexpected cached ancestry')
            x = probe('shallow-' + ('cached' if cached else 'empty'), 1, root=shallow, path=INVENTORY, message='须补完整历史')
            need(x['shallow'] and row(x)['baselineStatus'] == 'shallow-unresolved' and
                 any(i['path'] == SPEC and ('收据候选的祖先关系' if cached else 'baseline-commit 无法解析') in i['message']
                     for i in x['errors']), 'shallow not distinguished')
    mark('incomplete-history')
    inv = (product / INVENTORY).read_bytes()
    edited = json.loads(inv)
    edited['revisions'][SPEC]['receipt'] = 'docs/spec-evidence/qa-not-present/receipt.json'
    with replace_bytes(product, INVENTORY, inv, (json.dumps(edited, indent=2, ensure_ascii=False)+'\n').encode()):
        probe('missing-receipt', 1, path=SPEC, message='证据收据路径缺失')
    data = ('# Synthetic test rule\n\n> status: active\n> last-verified: 2027-01-01\n> baseline-commit: '+E+
            '\n\nThe synthetic active rule must provide a verification record.\n').encode()
    with replace_bytes(product, SYNTH, None, data):
        probe('new-rule-no-proof', 1, path=SYNTH, message='新增/变更现行约束缺结构化证据')
    mark('missing-rule-evidence')
    current, original = repo_active(product, E), repo_active(product, START)
    reported = sorted(r['path'] for r in base['rows'] if r['status'] == 'active')
    legacy = sorted(json.loads(inv)['legacy'])
    gates = []
    for rev in (START, E):
        plan = work / (rev + '.cjs')
        plan.write_bytes(run(product, 'git', 'show', rev + ':scripts/verification-plan.cjs').stdout)
        gates.append(json.loads(run(work, 'node', '-p', 'JSON.stringify(require('+json.dumps(str(plan))+').steps.map(s=>s.script))').stdout))
    need(current == reported and original == legacy and len(current) == 25 and
         gates[0] == gates[1] and len(gates[1]) == 54, 'active discovery / gate-order mismatch')
    write_json(report / 'discovery.json', {'original': original, 'legacy': legacy, 'current': current, 'reported': reported,
                                          'originalSteps': gates[0], 'currentSteps': gates[1]})
    mark('inventory-and-gate-order')
    require_source(product)
    need(len(meta['controls']) == len(set(meta['controls'])) == 10 and len(meta['runs']) == 12, 'incomplete receipts')
    meta['success'] = True
    record()
    print('10 public product controls passed; runner=' + platform.system())


def sys_optimized():
    import sys
    return sys.flags.optimize


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--report', type=Path, required=True)
    ap.add_argument('--native-windows', action='store_true')
    a = ap.parse_args()
    with TemporaryDirectory() as temp:
        main(Path(__file__).resolve().parents[2], Path(temp).resolve(), a.report.resolve(), a.native_windows)
