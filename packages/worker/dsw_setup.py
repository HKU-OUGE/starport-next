"""Fixed operator-side SSH bootstrap. Never receives API or SSH credentials."""
import base64
import hashlib
import json
import os
import pathlib
import platform
import re
import subprocess
import sys
import tempfile

ROOT = pathlib.Path.home() / '.local/share/starport-next-worker'
SOURCES = ('install.py', 'worker.py', 'guest_entry.py', 'configure_gpu.py', 'probe.py', 'gpu_probe.py')


def info(owner):
    if sys.platform != 'linux' or platform.machine() != 'x86_64' or sys.version_info < (3, 9):
        raise ValueError('unsupported_dsw_host')
    if ROOT.is_symlink() or ROOT.resolve() != ROOT:
        raise ValueError('worker_path_not_private')
    if not ROOT.exists():
        return dict(installed=False)
    receipt = json.loads((ROOT/'installation.json').read_text())
    cfg = json.loads((ROOT/'config.json').read_text())
    if receipt.get('installed') is not True or cfg.get('format') != 1:
        raise ValueError('worker_unverified')
    if not re.fullmatch('[a-f0-9]{64}', receipt.get('owner', '')):
        raise ValueError('worker_owner_invalid')
    for name in SOURCES[1:]:
        f = ROOT/name
        if f.is_symlink() or hashlib.sha256(f.read_bytes()).hexdigest() != receipt['sources'].get(name):
            raise ValueError('worker_source_changed')
    return dict(installed=True, owned=receipt['owner']==owner, indices=cfg.get('gpu_indices', []),
                cpus=len(cfg['cpu_indices']), memoryGiB=cfg['memory_gib'],
                receipt=hashlib.sha256(receipt['owner'].encode()).hexdigest())


def receive(stream, target, spec):
    size = spec['size']
    if type(size) is not int or not 0 < size <= 256*1024**2:
        raise ValueError('archive_size_invalid')
    h = hashlib.sha256()
    with target.open('xb') as out:
        while size:
            block = stream.read(min(size, 1024*1024))
            if not block:
                raise ValueError('incomplete_upload')
            out.write(block)
            h.update(block)
            size -= len(block)
    if h.hexdigest() != spec['sha256']:
        raise ValueError('archive_digest_mismatch')


def main(stream):
    q = json.loads(stream.readline(2*1024**2))
    owner = q['owner']
    if not re.fullmatch('[a-f0-9]{64}', owner):
        raise ValueError('invalid_owner')
    state = info(owner)
    if q['action'] == 'inspect':
        return state
    if q['action'] == 'install':
        if state['installed']:
            raise ValueError('worker_already_installed')
        # Install into an owned staging directory. Only this operation's temporary files are removed.
        with tempfile.TemporaryDirectory(prefix='.next-dsw-', dir=pathlib.Path.home()) as name:
            stage = pathlib.Path(name)
            for file in SOURCES:
                (stage/file).write_bytes(base64.b64decode(q['sources'][file], validate=True))
            receive(stream, stage/'rootfs.tar.gz', q['rootfs'])
            receive(stream, stage/'runtime.tar.bz2', q['runtime'])
            subprocess.run([sys.executable, '-I', str(stage/'install.py'),
                            '--rootfs', str(stage/'rootfs.tar.gz'), '--sha256', q['rootfs']['sha256'],
                            '--runtime-archive', str(stage/'runtime.tar.bz2'), '--runtime-sha256', q['runtime']['sha256'],
                            '--cpus', str(q['cpus']), '--memory-gib', str(q['memoryGiB']), '--owner', owner],
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True, timeout=900)
        return info(owner)
    if q['action'] == 'gpu' and state.get('owned') and not state['indices']:
        indices = q['indices']
        if not indices or any(type(i) is not int or not 0 <= i <= 255 for i in indices):
            raise ValueError('invalid_gpu_selection')
        subprocess.run([sys.executable, '-I', str(ROOT/'configure_gpu.py'),
                        '--indices', ','.join(map(str, indices)), '--apply'],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True, timeout=150)
        return info(owner)
    raise ValueError('worker_action_rejected')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        print(json.dumps(main(sys.stdin.buffer)))
    except Exception:
        print(json.dumps({'error': 'setup_incomplete'}))
        sys.exit(1)
