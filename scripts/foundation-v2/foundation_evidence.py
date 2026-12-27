"""Independent cross-platform structural checker for the exact Canvas Studio V2.0 manual.
Does not grant acceptance: original PowerShell matrix, raw named tests, full §12 gates,
three clients and human review remain mandatory. No product/online operations.
"""
import argparse, collections, csv, hashlib, json, os, re, stat, subprocess, sys
from pathlib import Path, PureWindowsPath
MANUAL="0c05c9fa30d4d219c49e4f87aeefacc73ca2aef8b38fbdf2554efcd97e946367"
FIELDS="编号 入口 场景 操作 预期 手册摘要 候选 适用版本 修复前 实际及次数 证据层级 测试或操作记录 结论 证据路径 差距及下一步".split()
LEGAL={"通过","产品失败","环境阻塞","未运行","经说明不适用"}
def sha(x): return hashlib.sha256(x).hexdigest()
def js(x): return json.dumps(x,ensure_ascii=False,separators=(',',':')).encode()
def require(test,msg):
    if not test: raise ValueError(msg)
def git(repo,*args): return subprocess.check_output(['git','-C',str(repo),*args])
def snapshot(repo):
    repo=Path(repo).resolve()
    require(not git(repo,'ls-files','-u'),'unresolved index')
    head=git(repo,'rev-parse','HEAD').decode().strip()
    paths=git(repo,'ls-files','--others','--exclude-standard','-z').decode('utf-8','strict').split('\0')
    extra=[]
    for name in sorted(filter(None,paths),key=lambda p:p.encode('utf-16-be')):
        file=repo/name
        require(stat.S_ISREG(file.lstat().st_mode),'untracked not regular')
        extra.append([name,sha(file.read_bytes())])
    diff=lambda *a:sha(git(repo,'diff','--no-ext-diff','--no-textconv','--binary','--no-renames',*a))
    state=dict(head=head,index=diff('--cached'),work=diff(),extra=sha(js(extra)))
    return {**state,'id':sha(js(state))}
def matrix(manual,stamp):
    raw=Path(manual).read_bytes()
    require(sha(raw)==MANUAL,'wrong manual')
    text=raw.decode('utf-8-sig').replace('\r\n','\n')
    before,after=text.split('\n## 14.',1)
    ids=[f'{k}{i:02d}' for k,n in zip('RIOHVNFG',[8,10,8,9,8,7,16,9]) for i in range(1,n+1)] + [f'E{i}' for i in range(1,8)]
    definitions={}
    for line in before.splitlines():
        m=re.match(r'^\| ([A-Z]\d{2,}|E\d+)(?: |\|)',line)
        if not m: continue
        code=m[1]; cols=line.split('|')
        require(code not in definitions and len(cols)==5 and all(x.strip() for x in cols[2:4]),'duplicate/malformed definition')
        definitions[code]=[x.strip() for x in cols[2:4]]
    require(set(ids)==set(definitions) and len(ids)==82,'definition set')
    rules=re.search(r"(?ms)^\$rules=@'\n(.*?)\n'@$",after).group(1).splitlines()
    require(collections.Counter(line.split()[0] for line in rules)==collections.Counter(ids),'rule set')
    rows=[]
    for rule in rules:
        code,channels,variants=rule.split()
        for ch in channels.split(','):
            for scene in variants.split(','):
                op,exp=definitions[code]
                rows.append(dict(zip(FIELDS,[code,ch,scene,op,exp,MANUAL.upper(),stamp,'','','','','','未运行','',''])))
    require(len(rows)==len(set(key(r) for r in rows))==418,'canonical row count')
    return rows
def key(row):return tuple(row[p] for p in FIELDS[:3])
def load(path):
    with Path(path).open(encoding='utf-8-sig',newline='') as f:
        d=csv.DictReader(f)
        require(d.fieldnames==FIELDS,'wrong/repeated headings')
        rows=list(d);require(all(None not in r and None not in r.values() for r in rows),'extra/missing cell')
        return rows
def write(path,rows):
    with Path(path).open('x',encoding='utf-8-sig',newline='') as f:
        w=csv.DictWriter(f,FIELDS,quoting=csv.QUOTE_ALL);w.writeheader();w.writerows(rows)
def contained(root,relative,sheet=None):
    root=Path(root).resolve(strict=True);w=PureWindowsPath(relative)
    require(relative and not w.is_absolute() and not w.drive and not w.root,'absolute evidence')
    parts=relative.replace('\\','/').split('/')
    require(all(x not in ('','.','..') and ':' not in x for x in parts),'ambiguous/escaping evidence')
    f=root
    for p in parts:
        f=f/p;require(not f.is_symlink(),'symlink evidence')
    require(f.resolve(strict=True).is_relative_to(root) and f.is_file() and f.stat().st_size>0,'empty/non-file evidence')
    require(sheet is None or not f.samefile(sheet),'self evidence')
    return f
def validate(manual,stamp,sheet,partial=False):
    rows=load(sheet);wanted={key(r):r for r in matrix(manual,stamp)}
    require(collections.Counter(map(key,rows))==collections.Counter(wanted.keys()),'wrong case/entry/scenario set or duplicates')
    tally=collections.Counter()
    for row in rows:
        k=key(row); ref=wanted[k]
        require(all(row[c]==ref[c] for c in FIELDS[:7]),str(k)+' source, candidate or definition mismatch')
        verdict=row['结论'];require(verdict in LEGAL,str(k)+' invalid verdict')
        tally[verdict]+=1
        if verdict=='未运行': continue
        if verdict!='通过':
            require(bool(row['差距及下一步'].strip()),str(k)+' missing explicit gap')
            if row['证据路径']:contained(Path(sheet).parent,row['证据路径'],sheet)
            continue
        for c in FIELDS[7:12]+['证据路径']:
            require(row[c].strip().lower() not in {'','待填','未运行','跳过','todo','none','null'},str(k)+' incomplete '+c)
        contained(Path(sheet).parent,row['证据路径'],sheet)
    if not partial: require(tally['通过']==418,'full row gate blocked: '+str(dict(tally)))
    return dict(tally)
def main():
    p=argparse.ArgumentParser();p.add_argument('op',choices=['init','check','partial']);p.add_argument('repo',type=Path);p.add_argument('manual',type=Path);p.add_argument('sheet',type=Path);a=p.parse_args()
    s=snapshot(a.repo)
    if a.op=='init':write(a.sheet,matrix(a.manual,s['id']))
    result=validate(a.manual,s['id'],a.sheet,partial=a.op!='check')
    require(snapshot(a.repo)==s,'candidate changed during check')
    print(json.dumps({'structuralCheckOnly':True,'snapshot':s,'verdicts':result},ensure_ascii=False,indent=2))
if __name__=='__main__':
    try:main()
    except (ValueError,OSError) as e:print(e,file=sys.stderr);sys.exit(1)
