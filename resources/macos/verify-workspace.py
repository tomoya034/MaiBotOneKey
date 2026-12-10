"""Read/verify an owned workspace; Core migration is invoked separately by OneKey.
Snapshot databases are inspected only after copying their complete stopped sets.
Live database checks use SQLite's consistent backup into a private scratch file.
"""
import hashlib, importlib, json, os, pathlib, re, shutil, sqlite3, sys, tempfile, tomllib
from importlib.metadata import distribution, version
from packaging.version import Version

def copy_snapshot_database(source, destination):
    """Open only a private copy of the stopped SQLite database and its sidecars."""
    assert source.is_file() and not source.is_symlink(), 'Snapshot database missing'
    shutil.copy2(source, destination)
    for suffix in ['-wal', '-shm']:
        sidecar = pathlib.Path(str(source) + suffix)
        assert not sidecar.is_symlink(), 'Unexpected snapshot sidecar'
        if sidecar.exists():
            assert sidecar.is_file(), 'Unexpected snapshot sidecar'
            shutil.copy2(sidecar, str(destination) + suffix)


def registry_roster(database):
    assert database.is_file() and not database.is_symlink(), 'Host registry missing'
    with sqlite3.connect(database.as_uri()+'?mode=ro', uri=True) as db:
        db.execute('BEGIN')
        assert db.execute('PRAGMA user_version').fetchone() == (1,), 'Unsupported registry schema'
        return db.execute('SELECT bot_id,directory,owned,initialization,desired_state FROM bots ORDER BY bot_id').fetchall()


def check_authentication_pair(old_auth, new_auth):
    for field in ('token_source', 'first_setup_completed', 'created_at', 'updated_at', 'setup_completed_at'):
        assert old_auth.get(field) == new_auth.get(field), 'Existing authentication/setup changed'
    old_token, new_token = old_auth.get('access_token'), new_auth.get('access_token')
    assert all(isinstance(token, str) and token for token in (old_token, new_token)), 'Missing authentication token'
    # Official HostCredentials rotates temporary tokens when each Host starts.
    # A configured credential must survive the candidate boot verbatim.
    rotated = (old_auth.get('token_source') == 'temporary'
               and all(re.fullmatch(r'[0-9a-f]{64}', token) for token in (old_token, new_token)))
    assert rotated or old_token == new_token, 'Existing authentication token changed'


mode, root, core, dashboard, sdk, raw_bots = sys.argv[1:7]
root = pathlib.Path(root).resolve()
os.environ['MAIBOT_INSTANCE_DIR'] = str(root)
assert version('maibot') == core and version('maibot-dashboard') == dashboard, 'Package pair mismatch'
assert sys.version_info[:2] == (3, 13) and version('maibot-plugin-sdk') == sdk, 'Python/SDK pair mismatch'
from src.common.paths import PACKAGED_INSTALL, RESOURCE_ROOT
from src.host.registry import SCHEMA_VERSION
from src.common.database.migrations.builtin import LATEST_SCHEMA_VERSION
gate = importlib.import_module('src.host.process')
bootstrap = importlib.import_module('src.host.bootstrap')
assert PACKAGED_INSTALL and SCHEMA_VERSION == 1 and callable(gate._run_gate) and callable(bootstrap.main), 'Required Host capabilities unavailable'
expected = json.loads(raw_bots)
# Original API2 callers pass a Bot list and were reviewed only for schema 48.
expected_schema = 48 if isinstance(expected, list) else expected.get('dataSchema')
assert type(expected_schema) is int and 1 <= expected_schema <= 1000000, 'Invalid expected data schema'
assert LATEST_SCHEMA_VERSION == expected_schema, 'Unreviewed data schema; retain existing deployment and complete snapshot'
from src.host.maintenance import HostMaintenance
from src.host.supervisor import BotSupervisor
from src.host.webui import create_host_app
from src.host import launcher
assert all(callable(f) for f in [HostMaintenance.finish, HostMaintenance.transfer_data,
    BotSupervisor.run_file_operation, create_host_app, launcher._command]), 'Required official Host lifecycle/transfer capabilities unavailable'
from src.plugin_runtime.runner.plugin_enabled import is_plugin_disabled
bots = expected if isinstance(expected, list) else expected.get('bots')
assert isinstance(bots, list) and bots, 'Missing expected Bot roster'
if mode == 'features':
    names = [('EULA_AGREE', 'EULA.md'), ('PRIVACY_AGREE', 'PRIVACY.md')]
    print(json.dumps({'hostApi': 1, 'registrySchema': SCHEMA_VERSION, 'dataSchema': LATEST_SCHEMA_VERSION,
        'agreements': {key: hashlib.md5((RESOURCE_ROOT/name).read_bytes()).hexdigest() for key,name in names},
        'terms': {name: hashlib.sha256((RESOURCE_ROOT/name).read_bytes()).hexdigest() for _,name in names}}))
    sys.exit(0)

for relative in ['host/config.toml', 'host/model_catalog.toml']:
    tomllib.loads((root/relative).read_text())
for bot in bots:
    directory = root / bot['directory']
    assert bot['directory'] in ('.', 'bots/'+bot['id']) and directory.is_dir(), 'Unsupported Bot path'
    for name in ['bot_config.toml', 'model_config.toml']:
        tomllib.loads((directory/'config'/name).read_text())
    for folder in (directory/'plugins').iterdir():
        if folder.name.startswith(('.', '__')): continue
        assert folder.is_dir() and not folder.is_symlink(), 'Unsupported plugin path'
        manifest = json.loads((folder/'_manifest.json').read_text())
        config = folder/'config.toml'
        assert not config.is_symlink() and (not config.exists() or config.is_file()), 'Redirected plugin enable configuration'
        # Official Runner skips version/dependency activation for explicitly
        # disabled plugins. Preserve their bytes without making them update blockers.
        if is_plugin_disabled(folder): continue
        for section, actual in [('sdk', sdk), ('host_application', core)]:
            bounds = manifest.get(section, {})
            if bounds.get('min_version'): assert Version(actual) >= Version(bounds['min_version']), 'Plugin version too old'
            if bounds.get('max_version'): assert Version(actual) <= Version(bounds['max_version']), 'Plugin version too new'
    temp = directory/'temp'
    assert not temp.is_symlink(), 'Redirected temp directory'
    temp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='onekey-verify-', dir=temp) as scratch:
        for index, path in enumerate((directory/'data').rglob('*')):
            if not path.is_file() or path.suffix not in ('.db', '.sqlite', '.sqlite3'): continue
            assert not path.is_symlink(), 'Redirected database'
            with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True) as source:
                with sqlite3.connect(str(pathlib.Path(scratch)/str(index))) as private:
                    source.backup(private)
                    assert private.execute('pragma quick_check').fetchall() == [('ok',)], 'Database integrity failure'
                    if mode == 'check' and path.name == 'MaiBot.db':
                        assert private.execute('pragma user_version').fetchone()[0] == LATEST_SCHEMA_VERSION, 'Bot migration not completed'

if len(sys.argv) > 7:
    snapshot = pathlib.Path(sys.argv[7])
    prior_host = (snapshot/'host/webui.json').exists()
    old_auth = json.loads((snapshot/('host' if prior_host else 'data')/'webui.json').read_text())
    new_auth = json.loads((root/'host/webui.json').read_text())
    check_authentication_pair(old_auth, new_auth)
    old_models = tomllib.loads((snapshot/('host/model_catalog.toml' if prior_host else 'config/model_config.toml')).read_text())
    catalog = tomllib.loads((root/'host/model_catalog.toml').read_text())
    for key in ['api_providers', 'models']:
        assert old_models.get(key) == catalog.get(key), 'Existing model catalog changed'
    # Single-bot deployments keep data in the root. Host deployments may
    # instead have a separate database for each registered Bot.
    directories = [pathlib.Path('.')]
    if (snapshot/'bots').is_dir():
        directories.extend(path.relative_to(snapshot) for path in (snapshot/'bots').iterdir() if path.is_dir())
    roster = {bot['directory'] for bot in bots}
    temp = root/'temp'
    temp.mkdir(exist_ok=True)
    if prior_host:
        with tempfile.TemporaryDirectory(prefix='onekey-roster-', dir=temp) as scratch:
            prior = pathlib.Path(scratch)/'registry.sqlite3'
            copy_snapshot_database(snapshot/'host/registry.sqlite3', prior)
            expected = sorted((b['id'], b['directory'], int(b['directory'] != '.'), 'initialized', b['desiredState']) for b in bots)
            assert registry_roster(prior) == registry_roster(root/'host/registry.sqlite3') == expected, 'Retained Bot registry changed'
    for directory in directories:
        old_path = snapshot/directory/'data/MaiBot.db'
        if not old_path.is_file():
            continue
        assert str(directory) in roster, 'Retained Bot missing from roster'
        current_path = root/directory/'data/MaiBot.db'
        assert current_path.is_file(), 'Retained Bot database missing'
        with tempfile.TemporaryDirectory(prefix='onekey-preserve-', dir=temp) as scratch:
            private = pathlib.Path(scratch)
            copy_snapshot_database(old_path, private/'before.db')
            with sqlite3.connect(current_path.as_uri()+'?mode=ro', uri=True) as live:
                with sqlite3.connect(str(private/'after.db')) as db:
                    live.backup(db)
                    db.execute('ATTACH DATABASE ? AS prior', (str(private/'before.db'),))
                    for table in ['mai_messages', 'chat_sessions']:
                        columns = [row[1] for row in db.execute('pragma prior.table_info('+table+')')]
                        actual = {row[1] for row in db.execute('pragma main.table_info('+table+')')}
                        assert columns and set(columns) <= actual, 'Retained message/session fields removed'
                        fields = ','.join('"'+name.replace('"','""')+'" COLLATE BINARY' for name in columns)
                        missing = db.execute(f'SELECT {fields} FROM prior.{table} EXCEPT SELECT {fields} FROM main.{table} LIMIT 1')
                        assert missing.fetchone() is None, 'Retained message/session fields changed'
print(json.dumps({'core': core, 'dashboard': dashboard, 'sdk': sdk, 'hostApi': 1, 'registrySchema': SCHEMA_VERSION, 'dataSchema': LATEST_SCHEMA_VERSION, 'bots': len(bots), 'integrity': 'ok', 'preserved': len(sys.argv)>7}))
