"""Real packaged-App quit/relaunch regression; only newly created isolated data."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time

parser = argparse.ArgumentParser()
parser.add_argument('--app', required=True)
parser.add_argument('--output', required=True)
args = parser.parse_args()
app = Path(args.app).resolve()
root = Path(tempfile.mkdtemp(prefix='OneKey Launcher 退出 🌱-')).resolve()
marker = root / 'test-persistence.txt'
marker.write_text('isolated launcher lifecycle marker')
env = dict(os.environ, PATH='/usr/bin:/bin', MAIBOT_ONEKEY_DATA_ROOT=str(root))
env.pop('ELECTRON_RUN_AS_NODE', None)
results = []
registry_before = None
try:
    for attempt in range(2):
        with (root / f'stdio-{attempt}.log').open('w') as log:
            child = subprocess.Popen([str(app / 'Contents/MacOS/MaiBot OneKey')],
                                     env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                deadline = time.monotonic() + 30
                while time.monotonic() < deadline:
                    logs = list(root.rglob('desktop.log'))
                    if any(f'启动 MaiBot OneKey，PID {child.pid}' in p.read_text() for p in logs):
                        break
                    if child.poll() is not None:
                        raise RuntimeError('Launcher exited before startup completed')
                    time.sleep(.1)
                else:
                    raise RuntimeError('Launcher startup deadline expired')
                time.sleep(3)
                registry = json.loads((root / 'MaiBotOneKeyDesktop/launcher/instances.json').read_text())
                identity = {'activeId': registry['activeId'], 'instances': registry['instances']}
                if registry_before is None:
                    registry_before = identity
                elif identity != registry_before:
                    raise RuntimeError('Relaunch changed registered instance identity or paths')
                started = time.monotonic()
                os.kill(child.pid, signal.SIGTERM)
                code = child.wait(timeout=15)
                trace = '\n'.join(p.read_text() for p in root.rglob('quit-trace.log'))
                trace = '\n'.join(line for line in trace.splitlines() if f'[pid {child.pid}]' in line)
                if code != 0 or 'quit: native will-quit' not in trace or 'quit: managed services stopped' not in trace:
                    raise RuntimeError(f'Incomplete native quit: exit={code}, trace={trace}')
                if marker.read_text() != 'isolated launcher lifecycle marker':
                    raise RuntimeError('Relaunch lost the external test marker')
                results.append({'attempt': attempt + 1, 'pid': child.pid, 'exit': code,
                                'seconds': round(time.monotonic() - started, 3), 'trace': trace})
            finally:
                if child.poll() is None:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=5)
except Exception as error:
    Path(args.output).write_text(json.dumps({'status': 'failed', 'error': str(error), 'root': str(root), 'attempts': results}, ensure_ascii=False, indent=2))
    raise
result = {'status': 'passed', 'root': str(root), 'PATH': '/usr/bin:/bin', 'attempts': results,
          'instanceIdentityPreserved': True, 'markerPreserved': True,
          'scope': 'real packaged launcher SIGTERM and relaunch; no Core/model GUI acceptance implied'}
Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2))
print(json.dumps(result, ensure_ascii=False))
