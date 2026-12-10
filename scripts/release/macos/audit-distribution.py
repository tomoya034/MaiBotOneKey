"""Read-only release gate; never signs, notarizes, removes quarantine or repairs input."""
import argparse,json,plistlib,re,subprocess
from urllib.parse import urlsplit
from pathlib import Path
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--app',required=True,type=Path)
p.add_argument('--team-id',required=True)
p.add_argument('--output',required=True,type=Path)
a=p.parse_args();bundle=a.app.resolve();info=plistlib.loads((bundle/'Contents/Info.plist').read_bytes())
checks=[]
def record(name,ok,detail):checks.append({'check':name,'passed':ok,'detail':detail})
def command(name,args):
 r=subprocess.run(args,capture_output=True,text=True);record(name,r.returncode==0,(r.stdout+r.stderr).strip());return r
record('production Bundle ID',info.get('CFBundleIdentifier')=='org.maibot.onekey.macos.alpha',info.get('CFBundleIdentifier'))
version=info.get('CFBundleVersion')
short_version=info.get('CFBundleShortVersionString')
record('numeric CFBundleVersion',isinstance(version,str) and bool(re.fullmatch(r'\d+\.\d+\.\d+',version)),version)
record('numeric updater version matches build',isinstance(short_version,str) and bool(re.fullmatch(r'\d+\.\d+\.\d+',short_version)) and short_version==version,
       {'CFBundleVersion':version,'CFBundleShortVersionString':short_version})
record('native downgrade prevention',info.get('ElectronSquirrelPreventDowngrades') is True,
       'Squirrel must compare the signed bundles numeric short versions; same-version reinstall remains allowed')
command('strict nested signature',['/usr/bin/codesign','--verify','--deep','--strict',str(bundle)])
signature=command('signature metadata',['/usr/bin/codesign','-dv','--verbose=4',str(bundle)])
metadata=signature.stdout+signature.stderr
record('Developer ID identity','Authority=Developer ID Application:' in metadata,'Developer ID Application required; ad-hoc is not a release identity')
record('expected Team ID',f'TeamIdentifier={a.team_id}\n' in metadata,'Publisher-supplied Team ID must match')
record('hardened runtime','(runtime)' in metadata,'runtime signature flag required')
record('no QA root override',not info.get('LSEnvironment',{}).get('MAIBOT_ONEKEY_DATA_ROOT'),'Production App must resolve existing standard user-data root')
feed=info.get('OneKeyUpdateFeedURL','')
url=urlsplit(feed if isinstance(feed,str) else '')
record('trusted updater configured',url.scheme=='https' and bool(url.hostname) and not(url.username or url.password or url.query or url.fragment)
       and info.get('OneKeyUpdateMode')=='signed-auto' and info.get('OneKeyUpdateTeamID')==a.team_id,
       'A credential-free HTTPS Squirrel static feed and the selected publisher Team ID must be pinned in the signed App')
command('notarization ticket stapled',['/usr/bin/xcrun','stapler','validate',str(bundle)])
command('Gatekeeper assessment',['/usr/sbin/spctl','--assess','--type','execute','--verbose=2',str(bundle)])
result={'schema':1,'app':str(bundle),'status':'passed' if all(c['passed'] for c in checks) else 'BLOCKED','checks':checks,'limits':'Does not prove updater rollback, all native launch entries, runtime plugin behavior, clean account installation or feed end-to-end.'}
a.output.parent.mkdir(parents=True,exist_ok=True);a.output.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
print(json.dumps({'status':result['status'],'passed':sum(c['passed'] for c in checks),'total':len(checks)}))
raise SystemExit(0 if result['status']=='passed' else 2)
