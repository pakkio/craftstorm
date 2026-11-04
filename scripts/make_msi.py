"""Build dist/Craftstorm-<version>-x64.msi from the packaged viewer folder (WiX 5).

usage: python scripts/make_msi.py [packaged-dir]
Needs the dotnet 8 SDK on PATH; WiX is installed into dist/.wix on first run.
"""
import os, subprocess, sys, uuid
from xml.sax.saxutils import quoteattr

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
build = os.path.join(root, 'build-vc170-64', 'newview')
src = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(build, 'RelWithDebInfo')
version = open(os.path.join(build, 'viewer_version.txt')).read().strip()
dist = os.path.join(root, 'dist')
out = os.path.join(dist, '.craftstorm.wxs')
os.makedirs(dist, exist_ok=True)
NS = uuid.UUID('6f1c2a52-6a53-4b0e-9d7e-0c7a5a1d3c11')
SKIP_EXT = {'.pdb', '.nsi', '.bat'}
SKIP_NAMES = {'FirestormOS-private-MSI.exe', 'build_data.json'}
SKIP_PREFIX = ('Phoenix-',)

n = 0
def ident(prefix):
    global n
    n += 1
    return '%s%d' % (prefix, n)

comps = []

def walk(d, rel, indent):
    lines = []
    pad = '  ' * indent
    for name in sorted(os.listdir(d)):
        p = os.path.join(d, name)
        if os.path.isdir(p):
            sub = walk(p, rel + name + '/', indent + 1)
            if sub:
                lines.append('%s<Directory Id="%s" Name=%s>' % (pad, ident('D'), quoteattr(name)))
                lines.extend(sub)
                lines.append('%s</Directory>' % pad)
        else:
            ext = os.path.splitext(name)[1].lower()
            if ext in SKIP_EXT or name in SKIP_NAMES or name.startswith(SKIP_PREFIX):
                continue
            cid = ident('C')
            guid = str(uuid.uuid5(NS, rel + name)).upper()
            key = ' KeyPath="yes"'
            is_main = rel == '' and name == 'craftstorm-bin.exe'
            lines.append('%s<Component Id="%s" Guid="%s">' % (pad, cid, guid))
            fid = 'MainExe' if is_main else ident('F')
            lines.append('%s  <File Id="%s" Source=%s%s />' % (pad, fid, quoteattr(p), key))
            if is_main:
                lines.append('%s  <Shortcut Id="StartMenuShortcut" Directory="ProgramMenuFolder" Name="Craftstorm" WorkingDirectory="INSTALLFOLDER" Advertise="no" />' % pad)
                lines.append('%s  <Shortcut Id="DesktopShortcut" Directory="DesktopFolder" Name="Craftstorm" WorkingDirectory="INSTALLFOLDER" Advertise="no" />' % pad)
            lines.append('%s</Component>' % pad)
            comps.append(cid)
    return lines

tree = walk(src, '', 3)
w = []
w.append('<?xml version="1.0" encoding="utf-8"?>')
w.append('<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">')
w.append('  <Package Name="Craftstorm" Manufacturer="Craftstorm" Version="%s" UpgradeCode="3b5d2f0e-8c4a-4f6b-9a1e-5d7c2e9b4a60" Scope="perMachine" Compressed="yes">' % version)
w.append('    <MajorUpgrade DowngradeErrorMessage="A newer version of Craftstorm is already installed." />')
w.append('    <MediaTemplate EmbedCab="yes" CompressionLevel="mszip" />')
w.append('    <StandardDirectory Id="ProgramFiles64Folder">')
w.append('      <Directory Id="INSTALLFOLDER" Name="Craftstorm">')
w.extend(tree)
w.append('      </Directory>')
w.append('    </StandardDirectory>')
w.append('    <StandardDirectory Id="ProgramMenuFolder" />')
w.append('    <StandardDirectory Id="DesktopFolder" />')
w.append('    <Feature Id="Main" Title="Craftstorm" Level="1">')
for c in comps:
    w.append('      <ComponentRef Id="%s" />' % c)
w.append('    </Feature>')
w.append('  </Package>')
w.append('</Wix>')
open(out, 'w', encoding='utf-8').write('\n'.join(w))
print(len(comps), 'files')

wix = os.path.join(dist, '.wix', 'wix.exe')
if not os.path.exists(wix):
    subprocess.check_call(['dotnet', 'tool', 'install', 'wix', '--version', '5.0.2', '--tool-path', os.path.join(dist, '.wix')])
msi = os.path.join(dist, 'Craftstorm-%s-x64.msi' % version)
subprocess.check_call([wix, 'build', out, '-arch', 'x64', '-o', msi])
for f in (out, msi.replace('.msi', '.wixpdb')):
    if os.path.exists(f): os.remove(f)
print(msi)
