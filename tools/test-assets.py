"""Isolated checks. Network disabled by default. --live-care DIR uses Nexus and copies of MHW fixtures."""
import hashlib
import base64
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error
import urllib.parse
import zipfile

root = Path(__file__).resolve().parents[1]
exe = Path(sys.argv[1]).resolve()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def live_care(request,downloads):
    def hashes():
        return {p.name:hashlib.sha256(p.read_bytes()).digest() for p in downloads.glob('*.zip')}
    original=hashes()
    before=request('api/health')['rows']
    assert len(before)==4 and all(r['needsEnrichment'] for r in before)
    def fill():
        request('api/health/run',dict(online=True,fill=True))
        for _ in range(240):
            report=request('api/health')
            if not report['caring']:
                return report
            time.sleep(.5)
        raise TimeoutError('Batch did not finish')
    report=fill()
    assert report['done']==4 and report['failures']==1,report['lastError']
    for row in report['rows']:
        assert not row['page'] and row['nexusPage'] and row['decision']=='legacy'
        if row['file_id']=='27512':
            assert '大小不符' in row['issues'] and row['needsEnrichment']
            assert not row['author'] and not row['summary'] and not row['image']
        else:
            assert not row['needsEnrichment'] and row['author'] and row['summary']
            assert row['mediaSource']=='Nexus' and request('api/meta/image/'+row['image'])
    assert fill()['total']==1
    request('api/health/undo',{})
    request('api/health/undo',{})
    assert request('api/health')['rows']==before and original==hashes()
    print('Live metadata, mismatch isolation, retry, batch undo and archive hashes passed')


def run(broken,fixtures=None):
    with tempfile.TemporaryDirectory(dir=root / 'tmp') as folder:
        data = Path(folder)
        db = data / 'modtrace.db'
        downloads = data / 'downloads'
        downloads.mkdir()
        cfg = data / 'bridge.json'
        cfg.write_text(json.dumps(dict(downloadDir=str(downloads), collectionRoot=str(data/'collections'),
                                       idmPath=str(Path(os.environ['SystemRoot'])/'System32'/'hostname.exe'))))
        con = sqlite3.connect(db)
        con.executescript((root/'router/schema.sql').read_text('utf8'))
        con.executescript('PRAGMA user_version=5; ALTER TABLE download_attempts ADD COLUMN expected INTEGER DEFAULT 0;')
        if broken:
            con.execute('CREATE TABLE assets(conflict TEXT)')
        if fixtures:
            for mod,fid,pattern in [('1982','27523','*-1982-3-0-1-*.zip'),('1982','29255','*-1982-4-0-*.zip'),
                                    ('3473','30108','*15.23*-3473-*.zip'),('3473','27512',None)]:
                dest=downloads/(fid+'.zip')
                if pattern:
                    dest.write_bytes(next(fixtures.rglob(pattern)).read_bytes())
                else:
                    with zipfile.ZipFile(dest,'w') as z:
                        z.writestr('example.txt','deliberate size mismatch')
                con.execute("INSERT INTO file_index(game_domain,mod_id,file_id,path,filename,size) VALUES('monsterhunterworld',?,?,?,?,?)",
                            (mod,fid,str(dest),dest.name,dest.stat().st_size))
        con.commit()
        con.close()
        port, bridge = free_port(), free_port()
        assert len({port, bridge, 38765, 38766}) == 4
        env = dict(os.environ, MODTRACE_TEST='1', MODTRACE_HEADLESS='1', MODTRACE_DATA_DIR=folder,
                   MODTRACE_DB_PATH=str(db), NEXUS_BRIDGE_PORT=str(bridge), NEXUS_BRIDGE_DRY_RUN='0',
                   NEXUS_BRIDGE_CONFIG=str(cfg), NEXUS_BRIDGE_COLLECTION_ROOT=str(data/'collections'))
        p = subprocess.Popen([exe, str(port)], env=env, creationflags=subprocess.CREATE_NO_WINDOW)
        def request(route, body=None):
            url = 'http://127.0.0.1:%d/%s' % (bridge if route=='download' else port, route)
            req = urllib.request.Request(url, None if body is None else json.dumps(body).encode(), {'Content-Type':'application/json'})
            with opener.open(req, timeout=4) as r:
                if route.startswith('api/meta/image/'):
                    assert 'max-age' in r.headers['Cache-Control']
                    return r.read()
                result = json.load(r)
                assert result['ok'], result
                return result
        try:
            if broken:
                assert p.wait(timeout=15) != 0
                con = sqlite3.connect(db)
                assert con.execute('pragma user_version').fetchone()[0]==5
                assert 'page' not in [r[1] for r in con.execute('pragma table_info(download_attempts)')]
                assert con.execute('pragma integrity_check').fetchone()[0]=='ok'
                con.close()
                print('Rollback passed')
                return
            for _ in range(60):
                try:
                    assert request('api/status')['pid']==p.pid
                    break
                except OSError:
                    time.sleep(.15)
            else:
                raise RuntimeError('No isolated service')
            backup = sqlite3.connect(next(data.glob('*.pre-v6.*.bak')))
            assert backup.execute('pragma user_version').fetchone()[0]==5
            backup.close()
            if fixtures:
                live_care(request,downloads)
                request('api/exit',{})
                p.wait(timeout=10)
                return
            buf=io.BytesIO()
            png=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
            with zipfile.ZipFile(buf,'w') as z:
                z.writestr('modinfo.ini','name=Sample\nauthor=Test')
                z.writestr('cover.png',png)
            for name, ids in [('a.zip',dict(gameDomain='demo',modId='5',fileId='7')),('b.zip',{})]:
                item=dict(filename=name,source='browser',exactBytes=len(buf.getvalue()),collectionId='sample',revision=4,
                          referrer='https://www.nexusmods.com/demo/mods/5?token=PRIVATE',
                          url='https://cdn.nexusmods.com/archive.zip?token=PRIVATE',**ids)
                reply=request('download',item)
                con=sqlite3.connect(db)
                record=con.execute('select status,page,revision,collection_id from download_attempts where id=?',(reply['id'],)).fetchone()
                assert record==('dispatched','https://www.nexusmods.com/demo/mods/5',4,'sample')
                con.close()
                (downloads/name).write_bytes(buf.getvalue())
            request('api/index/verify',{})
            for _ in range(70):
                report=request('api/health')
                if not report['caring'] and len(report['rows'])==2 and all(r['image'] for r in report['rows']):
                    break
                time.sleep(.2)
            a,b=report['rows']
            assert a['decision']=='confirmed' and b['decision']=='unknown'
            assert len(request('api/index')['files'])==1
            indexed=request('api/index')['files'][0]
            assert indexed['sourcePage']=='https://www.nexusmods.com/demo/mods/5'
            assert indexed['nexusPage']==indexed['sourcePage']+'?tab=files'
            with sqlite3.connect(db) as local:
                local.execute("UPDATE download_attempts SET page='' WHERE file_id='7'")
                local.execute("UPDATE file_index SET mod_page='' WHERE file_id='7'")
            local.close()
            derived=request('api/index')['files'][0]
            assert not derived['sourcePage'] and derived['nexusPage']==indexed['nexusPage']
            assert derived['identityState']==indexed['identityState']
            assert request('api/check-duplicate',dict(gameDomain='demo',modId='5'))['libraryCount']==1
            shared=dict(name='Shared',slug='shared',gameDomain='demo',gameId=1,revision=1,
                        items=[dict(modId='5',fileId='7',filename='alternate.zip',exactBytes=len(buf.getvalue()))])
            reuse=request('api/queue/submit',shared)
            assert (reuse['added'],reuse['reused'],reuse['savedBytes'])==(0,1,len(buf.getvalue()))
            assert not request('api/queue')['jobs']
            assert request('api/meta/image/'+a['image'])==png
            assert all((downloads/n).read_bytes()==buf.getvalue() for n in ('a.zip','b.zip'))
            con=sqlite3.connect(db)
            assert 'PRIVATE' not in '\n'.join(con.iterdump())
            assert con.execute("select count(*) from download_attempts where status='landed'").fetchone()[0]==2
            con.close()
            def repair(route="api/health/run"):
                request(route,{})
                for _ in range(100):
                    r=request('api/health')
                    if not r['caring']:
                        return r['rows']
                    time.sleep(.12)
                raise RuntimeError('Repair timeout')

            # Lose only a test cache file and recover it from the archive.
            (data/'meta'/a['image']).unlink()
            assert '缺少封面' in request('api/health')['rows'][0]['issues']
            assert repair()[0]['state']=='ready'
            assert request('api/meta/image/'+a['image'])==png
            repair('api/health/retry-media')
            assert request('api/health/progress')['total']==0
            identity=dict(gameDomain='demo',modId='5',fileId='7')
            request('api/health/confirm',dict(path=b['path'],**identity))
            assert all('重复副本' in r['issues'] for r in request('api/health')['rows'])
            request('api/health/undo',{})
            assert request('api/health')['rows'][1]['decision']=='unknown'
            request('api/collections/import',dict(name='Check',slug='check',gameDomain='demo',
                    items=[dict(filename='b.zip',exactBytes=len(buf.getvalue()),**identity)]))
            con=sqlite3.connect(db)
            con.execute("update assets set title='' where path=?",(a['path'],))
            con.commit()
            con.close()
            assert repair()[1]['decision']=='candidate'
            assert len(request('api/index')['files'])==1
            # Simulate a later edit, then verify all-or-nothing undo.
            con=sqlite3.connect(db)
            con.execute("update assets set title='Edited' where path=?",(a['path'],))
            con.commit()
            con.close()
            try:
                request('api/health/undo',{})
                raise AssertionError('Conflicting undo succeeded')
            except urllib.error.HTTPError as e:
                assert e.code==400
            a,b=request('api/health')['rows']
            assert a['title']=='Edited' and b['decision']=='candidate'
            with (downloads/'a.zip').open('ab') as f:
                f.write(b'changed')
            (downloads/'b.zip').unlink()
            a,b=request('api/health')['rows']
            assert '大小不符' in a['issues'] and '文件缺失' in b['issues']
            print('Cache retry, duplicates, missing file, mismatch, candidates and conflicting undo passed')
            assert request('api/check-duplicate',dict(gameDomain='demo',modId='5'))['libraryCount']==0
            batch=dict(name='Smoke',slug='smoke',gameDomain='demo',gameId=1,revision=2,
                       items=[dict(modId='21',fileId='31',filename='one.zip'),dict(modId='22',fileId='32',filename='two.zip')])
            collection=request('api/collections/import',batch)['id']
            check=request('api/collections/check?id='+urllib.parse.quote(collection))
            assert check['missingCount']==2
            pick=dict(collectionId=collection,updatedAt=check['updatedAt'],keys=[check['missing'][0]['key']])
            for route,bad in [('api/collections/fill',dict(pick,updatedAt=0)),('api/dropzone/prepare',pick)]:
                try:
                    request(route,bad)
                    raise AssertionError('Invalid selection accepted')
                except urllib.error.HTTPError as e:
                    assert e.code==400
            assert request('api/collections/fill',pick)['added']==1
            jobs=request('api/queue')['jobs']
            assert len(jobs)==1 and jobs[0]['filename']=='one.zip'
            second=dict(batch,name='Second',slug='second',items=[batch['items'][0],
                        dict(modId='21',fileId='33',filename='new-version.zip')])
            request('api/collections/import',second)
            reply=request('api/queue/submit',second)
            assert reply['merged']==1 and reply['added']==1 and reply['reused']==0
            current=request('api/collections/check?id='+urllib.parse.quote(collection))
            assert current['pendingCount']==1 and len(request('api/queue')['jobs'])==2
            request('api/queue/control',dict(id=jobs[0]['id'],action='cancel'))
            def report():
                return request('api/collections/check?id='+urllib.parse.quote(collection))
            new=dict(batch,name='Renamed',revision=3,previousUpdate=current['updatedAt'],
                     items=[dict(batch['items'][0],optional=True)])
            assert request('api/collections/import',new)['id']==collection
            changed=report()
            assert changed['history']==[2] and changed['missing'][0]['optional']
            assert request('api/meta/sync',batch)['unchanged'] and report()['revision']==3
            restore=dict(collectionId=collection,revision=2,previousUpdate=current['updatedAt'])
            assert len(request('api/collections/history',restore)['manifest']['items'])==2
            try:
                request('api/collections/restore',restore)
                raise AssertionError('Stale restoration accepted')
            except urllib.error.HTTPError as e:
                assert e.code==400
            request('api/collections/restore',dict(restore,previousUpdate=changed['updatedAt']))
            assert report()['history']==[3] and report()['total']==2 and not report()['missing'][0]['optional']
            print('Revision switch, optional flag, stale rollback and background sync passed')
            print('Global reuse, concurrent merge and distinct version queue passed')
            print('Collection selection, stale preview and Dropzone rejection passed')
            request('api/exit',{})
            p.wait(timeout=10)
            print('Backup, intent, landing, automatic metadata, cover cache and privacy passed')
        finally:
            if p.poll() is None:
                p.kill()
                p.wait()


if sys.argv[2:3]==['--live-care']:
    run(False,Path(sys.argv[3]))
else:
    run(False)
    run(True)
