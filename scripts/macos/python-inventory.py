"""Collect the installed test runtime and match cached artifacts to official PyPI hashes.
Run with the isolated Core Python, never a user's daily environment. No extraction or installation.
"""
import argparse
import concurrent.futures
import email
import hashlib
import importlib.metadata
import json
import pathlib
import platform
import subprocess
import sys
import tarfile
import urllib.request
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument('--cache', action='append', default=[])
parser.add_argument('--output', required=True)
args = parser.parse_args()
normalize = lambda value: value.lower().replace('_', '-').replace('.', '-')
packages = {}
for dist in importlib.metadata.distributions():
    packages[(normalize(dist.metadata['Name']), dist.version)] = {
        'name': dist.metadata['Name'], 'version': dist.version,
        'wheelTags': [line[5:] for line in (dist.read_text('WHEEL') or '').splitlines() if line.startswith('Tag: ')],
        'artifacts': [],
    }
artifacts = []
for cache in args.cache:
    source = pathlib.Path(cache)
    files = [source] if source.is_file() else list(source.rglob('*.body')) + list(source.rglob('*.whl'))
    for path in files:
        try:
            metadata = None
            if zipfile.is_zipfile(path):
                with zipfile.ZipFile(path) as archive:
                    name = next((item for item in archive.namelist() if item.endswith('.dist-info/METADATA')), None)
                    if name:
                        metadata = email.message_from_bytes(archive.read(name))
            else:
                with path.open('rb') as stream:
                    gzip = stream.read(2) == b'\x1f\x8b'
            if metadata is None and not zipfile.is_zipfile(path) and gzip:
                with tarfile.open(path, 'r:gz') as archive:
                    item = next((item for item in archive if item.name.endswith('/PKG-INFO') and item.size < 2_000_000), None)
                    if item:
                        metadata = email.message_from_bytes(archive.extractfile(item).read())
            if metadata:
                key = (normalize(metadata['Name']), metadata['Version'])
                if key in packages:
                    artifact = {'sha256': hashlib.file_digest(path.open('rb'), 'sha256').hexdigest()}
                    packages[key]['artifacts'].append(artifact)
                    artifacts.append((key, artifact))
        except (OSError, ValueError, tarfile.TarError, zipfile.BadZipFile):
            continue

def verify(item):
    key, package = item
    if not package['artifacts']:
        package['artifactNote'] = 'No matching download in supplied cache; pip/packaging may originate in the fixed Python seed.'
        return
    url = f'https://pypi.org/pypi/{key[0]}/{key[1]}/json'
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            data = json.load(response)
        for artifact in package['artifacts']:
            match = next((file for file in data['urls'] if file['digests']['sha256'] == artifact['sha256']), None)
            artifact.update({'verifiedAgainst': url, 'verified': bool(match)})
            if match:
                artifact.update({'filename': match['filename'], 'source': match['url'], 'requiresPython': match['requires_python']})
            else:
                artifact['note'] = 'Locally built wheel or artifact absent from this PyPI release; inspect sdist provenance separately.'
    except Exception as error:
        package['verificationError'] = str(error)

with concurrent.futures.ThreadPoolExecutor(max_workers=6) as executor:
    list(executor.map(verify, packages.items()))

native = []
root = pathlib.Path(sys.prefix)
for path in root.rglob('*'):
    if not path.is_file() or path.is_symlink():
        continue
    with path.open('rb') as stream:
        magic = stream.read(4).hex()
    if magic not in ('cffaedfe', 'cefaedfe', 'cafebabe', 'bebafeca'):
        continue
    description = subprocess.run(['/usr/bin/file', '-b', str(path)], capture_output=True, text=True, check=True).stdout.strip()
    dependencies = subprocess.run(['/usr/bin/otool', '-L', str(path)], capture_output=True, text=True, check=True).stdout.splitlines()[1:]
    signature = subprocess.run(['/usr/bin/codesign', '-dv', '--verbose=2', str(path)], capture_output=True, text=True)
    native.append({'path': str(path.relative_to(root)), 'sha256': hashlib.file_digest(path.open('rb'), 'sha256').hexdigest(),
                   'architecture': description, 'dependencies': [line.strip() for line in dependencies],
                   'signatureInspection': signature.stderr.strip(), 'containsArm64': 'arm64' in description})
result = {'python': sys.version, 'executable': sys.executable, 'prefix': sys.prefix,
          'os': platform.mac_ver()[0], 'arch': platform.machine(),
          'packages': sorted(packages.values(), key=lambda item: item['name'].lower()), 'nativeLibraries': native,
          'trustScope': 'Local ad-hoc Alpha runtime only; no Developer ID, Hardened Runtime, quarantine, or notarization claim.'}
pathlib.Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2))
print(json.dumps({'packages': len(packages), 'nativeLibraries': len(native),
                  'allNativeContainArm64': all(item['containsArm64'] for item in native),
                  'verifiedArtifacts': sum(bool(item.get('verified')) for _, item in artifacts),
                  'unmatchedArtifacts': sum(not item.get('verified', False) for _, item in artifacts),
                  'verificationErrors': sum('verificationError' in item for item in packages.values()), 'output': args.output}))
