"""Runs only against a transaction copy. Does not modify installed package files."""
import hashlib, http.cookiejar, json, os, pathlib, signal, socket, sqlite3, subprocess, sys, time, tomllib, urllib.request
from importlib.metadata import version, distribution
from packaging.version import Version

root=pathlib.Path(sys.argv[2]).resolve()
target=sys.argv[3]
expected_dashboard=sys.argv[4] if len(sys.argv)>4 else None
known_patches={
    '1.9.13+onekey.alpha42':'878ea2b94c585f19e05860c21983f7e41db34671',
    '1.9.13+onekey.alpha5':'fd86b13654ef3e1e560695e75642421c605f7f5f',
    '1.9.13+onekey.alpha5.clean1':'fd86b13654ef3e1e560695e75642421c605f7f5f',
    '1.9.12+onekey.clean1':'official',
}
expected_patch=sys.argv[5] if len(sys.argv)>5 else known_patches.get(version('maibot-dashboard'))
os.environ['MAIBOT_INSTANCE_DIR']=str(root)
assert Version(version('maibot'))==Version(target), 'Core version mismatch'
assert sys.version_info[:2]==(3,13), 'Unreviewed Python version'
dashboard=distribution('maibot-dashboard')
if expected_dashboard: assert dashboard.version==expected_dashboard, 'Dashboard version mismatch'
if '+onekey.' in dashboard.version:
    provenance=json.loads(dashboard.read_text('onekey-provenance.json'))
    assert provenance['version']==dashboard.version and provenance['patchCommit']==expected_patch, 'Dashboard patch provenance mismatch'
    for path,digest in provenance['files'].items():
        assert hashlib.sha256(pathlib.Path(dashboard.locate_file(path)).read_bytes()).hexdigest()==digest, 'Dashboard patch artifact changed'
config_path=root/'config/bot_config.toml'
config=tomllib.loads(config_path.read_text())
def isolated_ports(doc, fresh=False):
    # Core also starts the legacy message and API listeners. Isolate all listeners,
    # not only WebUI, so candidate validation never competes with a running instance.
    held=[]
    try:
        for section,host_key,port_key,default,list_host in [('http','host','port',8001,True),('maim_message','ws_server_host','ws_server_port',8000,False),('maim_message','api_server_host','api_server_port',8090,False)]:
            part=doc.setdefault(section,{})
            probe=socket.socket(); held.append(probe)
            wanted=int(part.get(port_key,default)) if fresh else 0
            try: probe.bind(('127.0.0.1',wanted))
            except OSError:
                if not fresh: probe.bind(('127.0.0.1',0))
                else:
                    # Persisted bindings must avoid the OS ephemeral range.
                    # Normal starts still detect conflicts; existing configs
                    # are only changed through explicit GUI port repair.
                    import secrets
                    for attempt in range(100):
                        try:
                            probe.bind(('127.0.0.1',18000+secrets.randbelow(22001)))
                            break
                        except OSError: pass
                    else: raise RuntimeError('找不到可用的本机端口，未修改现有实例')
            part[port_key]=probe.getsockname()[1]
            part[host_key]=['127.0.0.1'] if list_host else '127.0.0.1'
        return int(doc['http']['port'])
    finally:
        for probe in held: probe.close()
if sys.argv[1]=='prepare-first':
    assert root.name=='candidate' and root.parent.parent.name=='transactions', 'Only a fresh transaction copy may select a port'
    import tomlkit
    doc=tomlkit.parse(config_path.read_text())
    port=isolated_ports(doc,fresh=True)
    config_path.write_text(tomlkit.dumps(doc))
    print(json.dumps({'firstInstallPort':port,'existingServicesUntouched':True}))
    sys.exit(0)
tomllib.loads((root/'config/model_config.toml').read_text())
for p in (root/'plugins').glob('*/_manifest.json'):
    plugin=json.loads(p.read_text()); host=plugin.get('host_application',{})
    sdk=plugin.get('sdk',{})
    if sdk.get('min_version'): assert Version(version('maibot-plugin-sdk'))>=Version(sdk['min_version']), f'Plugin {p.parent.name}: SDK too old'
    if sdk.get('max_version'): assert Version(version('maibot-plugin-sdk'))<=Version(sdk['max_version']), f'Plugin {p.parent.name}: SDK too new'
    if host.get('min_version'): assert Version(target)>=Version(host['min_version']), f'Plugin {p.parent.name}: Core too old'
    if host.get('max_version'): assert Version(target)<=Version(host['max_version']), f'Plugin {p.parent.name}: Core too new'
for folder in (root/'plugins').iterdir():
    if folder.is_dir() and not folder.name.startswith('.'):
        assert (folder/'_manifest.json').is_file(), f'Plugin {folder.name}: missing compatibility manifest'
for p in (root/'data').rglob('*'):
    if p.is_file() and p.suffix in ('.db','.sqlite','.sqlite3'):
        with sqlite3.connect(p.as_uri()+'?mode=ro',uri=True) as db:
            assert db.execute('PRAGMA integrity_check').fetchall()==[('ok',)], f'Database integrity: {p.relative_to(root)}'
            if sys.argv[1]=='check-paired' and p.name=='MaiBot.db':
                from src.common.database.migrations.builtin import LATEST_SCHEMA_VERSION
                assert db.execute('PRAGMA user_version').fetchone()[0]==LATEST_SCHEMA_VERSION, 'Current data schema is not paired with the old Core; restore its complete snapshot first'
if sys.argv[1] in ('check','check-paired'):
    print(json.dumps({'core':version('maibot'),'dashboard':version('maibot-dashboard'),'python':sys.version.split()[0],'databases':'ok','plugins':'compatible'}))
    sys.exit(0)

# Use the original port only while the managed service is stopped. Never alter user bindings.
# A candidate never binds the active instance's port or exposes its copied data to the LAN.
# Only this transaction copy is temporarily rebound; preserve the exact original TOML bytes.
original_config=config_path.read_bytes()
import tomlkit
boot_config=tomlkit.parse(original_config.decode())
port=isolated_ports(boot_config)
config_path.write_text(tomlkit.dumps(boot_config))
with socket.socket() as s:
    s.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
    s.bind(('127.0.0.1',port))
log=open(root/'health-core.private.log','ab',buffering=0)
env=dict(os.environ,MAIBOT_ONEKEY='1',MAIBOT_ONEKEY_VERSION='0.1.0-alpha.5',HTTP_HOST='127.0.0.1')
env.pop('MAIBOT_PACKAGE_RUNNER',None)
# Match the existing OneKey launcher handling for the upstream informational notices.
from src.common.paths import RESOURCE_ROOT
for key,name in [('EULA_AGREE','EULA.md'),('PRIVACY_AGREE','PRIVACY.md')]:
    env[key]=hashlib.md5((RESOURCE_ROOT/name).read_bytes()).hexdigest()
process=subprocess.Popen([sys.executable,'-B','-I','-X','utf8','-m','src.cli.tool','run','--directory',str(root)],cwd=root,env=env,stdout=log,stderr=log)
def interrupted(*_): raise RuntimeError('Candidate validation cancelled')
signal.signal(signal.SIGTERM,interrupted)
base=f'http://127.0.0.1:{port}'
cookies=http.cookiejar.CookieJar(); client=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookies))
try:
    deadline=time.monotonic()+120
    result=None
    healthy=False
    while time.monotonic()<deadline:
        assert process.poll() is None, 'Candidate Core exited; inspect private health log in transaction folder'
        try:
            with client.open(base+'/',timeout=2) as r:
                assert r.status==200 and b'<!doctype html' in r.read().lower(), 'Dashboard unavailable'
            token=json.loads((root/'data/webui.json').read_text())['access_token']
            request=urllib.request.Request(base+'/api/webui/auth/verify',data=json.dumps({'token':token}).encode(),headers={'Content-Type':'application/json'})
            with client.open(request,timeout=3) as r: assert r.status==200
            with client.open(base+'/api/webui/system/status',timeout=3) as r: result=json.load(r)
            assert result['running'] and Version(result['version'])==Version(target), 'Runtime version mismatch'
            with client.open(base+'/api/webui/plugins/installed',timeout=3) as r: plugins=json.load(r)
            installed={p['id']:p for p in plugins.get('plugins',[])}
            expected={json.loads(p.read_text())['id'] for p in (root/'plugins').glob('*/_manifest.json') if not p.parent.name.startswith(('.', '__'))}
            assert expected.issubset(installed), 'A declared plugin is missing from the installed list'
            for p in installed.values():
                assert p.get('load_status') not in ('failed','error','incompatible'), f'Plugin did not start: {p.get("id")}'
                if p.get('enabled') is not False and p.get('load_status')!='success':
                    raise OSError('Plugins are still starting')
            healthy=True
            break
        except (OSError,ValueError,KeyError): time.sleep(.5)
    assert healthy, 'Candidate Core HTTP/login/plugin health timed out'
    from websockets.sync.client import connect
    cookie='; '.join(f'{c.name}={c.value}' for c in cookies)
    with connect(f'ws://127.0.0.1:{port}/api/webui/ws',additional_headers={'Cookie':cookie},open_timeout=5) as ws:
        ready=json.loads(ws.recv(timeout=5))
        assert ready.get('event')=='ready', 'Core WebSocket did not become ready'
    # Require a stable process, not a transient HTTP response from a dying worker.
    time.sleep(2)
    assert process.poll() is None, 'Candidate Core exited after readiness'
    print(json.dumps({'runtime':target,'dashboard':version('maibot-dashboard'),'http':200,'login':True,'status':True,'plugins':True,'pluginStates':[{'id':p['id'],'enabled':p.get('enabled'),'loadStatus':p.get('load_status')} for p in installed.values()],'websocket':True}))
finally:
    process.terminate()
    try: process.wait(timeout=20)
    except subprocess.TimeoutExpired: process.kill();process.wait(timeout=10)
    log.close()
    config_path.write_bytes(original_config)
