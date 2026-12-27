"""Linux release comparison. Run from repository root after building both binaries."""
import argparse
import contextlib
import http.client
import json
import os
from pathlib import Path
import socket
import statistics
import subprocess
import time
import tempfile

BIN = Path('target/release').resolve()
PROGRAMS = [BIN / 'firelite', BIN / 'firelite-blood']
BUCKET = 'demo-firelite.appspot.com'
OBJECT = f'/storage/v1/b/{BUCKET}/o/bench%2Fdata'
UPLOAD = f'/upload/storage/v1/b/{BUCKET}/o?uploadType=media&name=bench%2Fdata'
DATA = bytes(range(256)) * 16


def request(conn, method, path, body=None):
    conn.request(method, path, body, {'Content-Type': 'application/octet-stream'})
    resp = conn.getresponse()
    payload = resp.read()
    if not 200 <= resp.status < 300:
        raise RuntimeError((method, path, resp.status, payload[:200]))
    return payload


@contextlib.contextmanager
def daemon(binary, project="demo-firelite", persist=None):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    host = f'127.0.0.1:{port}'
    start = time.perf_counter_ns()
    extra = ['--project', project]
    if binary.name != 'firelite':
        extra.append('--dispatch-local')
    if persist:
        extra.extend(['--persist', persist])
    with subprocess.Popen([binary, 'daemon', '--host', '127.0.0.1', '--port', str(port), *extra],
                          stdout=subprocess.DEVNULL) as proc:
        try:
            while True:
                if proc.poll() is not None or time.perf_counter_ns() - start > 5_000_000_000:
                    raise RuntimeError(f'{binary} did not start')
                conn = http.client.HTTPConnection(host, timeout=3)
                try:
                    if request(conn, 'GET', '/__/health') != b'ok':
                        raise RuntimeError('invalid health response')
                    break
                except ConnectionRefusedError:
                    conn.close()
                    time.sleep(0.0001)
            elapsed = (time.perf_counter_ns() - start) / 1e6
            yield conn, proc.pid, elapsed, 'http://' + host
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()


def executables():
    command = ['cargo', 'test', '--release', '--no-run', '--message-format=json']
    for suite in ['auth_contract', 'tasks_contract', 'storage_contract', 'pubsub_contract', 'management_console']:
        command.extend(['--test', suite])
    cargo = subprocess.run(command, stdout=subprocess.PIPE, text=True, check=True)
    for line in cargo.stdout.splitlines():
        obj = json.loads(line)
        if obj.get('executable') and 'test' in obj['target']['kind']:
            yield obj['executable']


def persistence(binary):
    def users(project):
        with daemon(binary, project, db) as (conn, *_):
            path = f'/emulator/v1/projects/{project}/accounts'
            return json.loads(request(conn, 'GET', path))['users']

    with tempfile.TemporaryDirectory() as work:
        db = str(Path(work) / 'auth.sqlite')
        for project in ['demo-one', 'demo-two']:
            with daemon(binary, project, db) as (conn, *_):
                conn.request('POST', '/identitytoolkit.googleapis.com/v1/accounts:signUp?key=test',
                             json.dumps({'email': 'one@example.test', 'password': 'test-only'}),
                             {'Content-Type': 'application/json'})
                response = conn.getresponse()
                if response.status != 200 or not json.loads(response.read()).get('localId'):
                    raise RuntimeError('persistent signup failed')
        if len(users('demo-one')) != 1:
            raise RuntimeError('missing persisted account')
        subprocess.run([binary, 'reset', '--project', 'demo-one', '--persist', db], check=True)
        if users('demo-one') or len(users('demo-two')) != 1:
            raise RuntimeError('reset did not isolate projects')


def cross_restart(first, second):
    with tempfile.TemporaryDirectory() as work:
        db = str(Path(work) / 'shared.sqlite')
        payload = json.dumps({'email': 'roundtrip@example.test', 'password': 'local-only'})
        uid = None
        for program, action in [(first, 'signUp'), (second, 'signInWithPassword'), (first, 'signInWithPassword')]:
            with daemon(program, persist=db) as (conn, *_):
                conn.request('POST', '/identitytoolkit.googleapis.com/v1/accounts:' + action + '?key=fake',
                             payload, {'Content-Type': 'application/json'})
                response = conn.getresponse()
                record = json.loads(response.read())
                if response.status != 200 or not record.get('localId') or (uid and record['localId'] != uid):
                    raise RuntimeError(f'{program.name}: account changed across SQLite restart')
                uid = record['localId']


def selective_worker(binary):
    """Exercise reload and crash recovery through the CLI, not Rust's private supervisor."""
    with tempfile.TemporaryDirectory() as work, socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
        sock.close()
        root = Path(work)
        (root / 'package.json').write_text('{"type":"module"}')
        (root / 'index.js').write_text("export { api } from './api.js'; export { cron } from './cron.js';")
        (root / 'cron.js').write_text("throw Error('unselected export loaded'); export const cron = {};")
        source = """
export const api = Object.assign((req, res) => {
  res.end(JSON.stringify({version: VERSION, pid: process.pid}));
  if (req.url === '/crash') setTimeout(() => process.exit(17), 10);
}, { __trigger: { name: 'api', regions: ['us-central1'], httpsTrigger: {} } });
"""
        (root / 'api.js').write_text(source.replace('VERSION', '1'))
        cmd = [binary, 'functions', '--watch', work, '--port', str(port), '--project', 'demo-firelite',
               '--filter', 'api', '--selective-load']
        with subprocess.Popen(cmd, stdout=subprocess.DEVNULL) as proc:
            def probe(version, previous=None, suffix='/'):
                until = time.monotonic() + 15
                while time.monotonic() < until and proc.poll() is None:
                    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
                    try:
                        conn.request('GET', '/demo-firelite/us-central1/api' + suffix)
                        response = conn.getresponse()
                        if response.status == 200:
                            record = json.loads(response.read())
                            if record['version'] == version and record['pid'] != previous:
                                return record['pid']
                    except (OSError, http.client.HTTPException):
                        pass
                    finally:
                        conn.close()
                    time.sleep(0.05)
                raise RuntimeError(f'selective worker did not reach version {version}')
            try:
                first = probe(1)
                (root / 'api.js').write_text(source.replace('VERSION', '2'))
                second = probe(2, first)
                probe(2, suffix='/crash')
                probe(2, second)
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()


def contracts(binary, app, suites):
    print('Testing', binary, flush=True)
    # These three tests construct private Rust state or inject a worker directly.
    # Do not silently run that code and count it as coverage of an external daemon.
    internal = {
        'auth_users_persist_across_app_restarts_and_can_be_reset',
        'pubsub_publish_dispatches_gen1_and_gen2_function_event_shapes',
        'cloud_tasks_create_dispatches_to_configured_function_queue',
    }
    projects = {
        'auth_password_sign_in_uses_configured_project': 'bf-demo-a24dc',
        'auth_recaptcha_discovery_and_mfa_codes_use_configured_project': 'bf-demo-a24dc',
        'auth_first_factor_phone_code_signs_in_and_is_single_use': 'demo-phone',
    }
    failed = []
    count = 0
    for suite in suites:
        listing = subprocess.check_output([suite, '--list'], text=True)
        for line in listing.splitlines():
            if not line.endswith(': test'):
                continue
            case = line.removesuffix(': test')
            if case in internal:
                continue
            count += 1
            with daemon(binary, projects.get(case, 'demo-firelite')) as (_, _, _, url):
                result = subprocess.run([suite, '--exact', case], timeout=60, text=True,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        env=dict(os.environ, FIRELITE_CONTRACT_URL=url))
                if result.returncode or '1 passed' not in result.stdout:
                    print(result.stdout, flush=True)
                    failed.append(case)
    print(f'{count - len(failed)}/{count} external HTTP contracts passed', flush=True)
    if not count:
        raise RuntimeError('no external tests found')
    try:
        persistence(binary)
        print('SQLite restart and project reset passed', flush=True)
    except (RuntimeError, subprocess.SubprocessError, OSError) as exc:
        print('Persistence test failed:', exc, flush=True)
        failed.append('persistence')
    try:
        selective_worker(binary)
        print('Selective Functions load, reload and crash recovery passed', flush=True)
    except (RuntimeError, subprocess.SubprocessError, OSError) as exc:
        print('Selective worker test failed:', exc, flush=True)
        failed.append('selective worker')
    if app:
        with daemon(binary) as (_, _, _, url):
            if subprocess.run(['node', 'bloodport/app.mjs', str(app), url], timeout=30).returncode:
                failed.append('Application storage probe')
    for script in ['auth-sdk', 'auth-admin-sdk', 'storage-sdk', 'google-cloud-storage-sdk',
                   'pubsub-sdk', 'functions-raw-body', 'emulators']:
        proc = subprocess.run(['node', f'harness/src/test-{script}.mjs'], timeout=60,
                              env=dict(os.environ, FIRELITE_BIN=str(binary)))
        if proc.returncode:
            failed.append(script)
    if failed:
        print('Failed checks:', binary.name, ', '.join(failed), flush=True)
    return not failed


def cycle(conn):
    info = json.loads(request(conn, 'POST', UPLOAD, DATA))
    if info['name'] != 'bench/data' or int(info['size']) != len(DATA):
        raise RuntimeError('invalid upload metadata')
    if request(conn, 'GET', OBJECT + '?alt=media') != DATA:
        raise RuntimeError('bad download')
    request(conn, 'DELETE', OBJECT)


def sample(binary):
    with daemon(binary) as (conn, pid, startup, _):
        for _ in range(50):
            cycle(conn)
        rss = int(Path(f'/proc/{pid}/status').read_text().split('VmRSS:')[1].split()[0])
        start = time.perf_counter()
        for _ in range(1000):
            cycle(conn)
        return startup, rss / 1024, 1000 / (time.perf_counter() - start)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--app', type=Path, help='Application checkout with functions dependencies')
    parser.add_argument('--rounds', type=int, default=9)
    args = parser.parse_args()
    suites = list(executables())
    results = {p: [] for p in PROGRAMS}
    failed = [p.name for p in PROGRAMS if not contracts(p, args.app, suites)]
    cross_restart(*PROGRAMS)
    cross_restart(*reversed(PROGRAMS))
    print('Rust ↔ Blood SQLite restart passed')
    for i in range(args.rounds):
        for binary in PROGRAMS[::1 if i % 2 == 0 else -1]:
            results[binary].append(sample(binary))
    if args.rounds:
        print('binary,MiB,ready_ms,warm_RSS_MiB,cycles_per_second (medians)')
    for binary, samples in results.items():
        if not samples:
            continue
        print(binary.name, round(binary.stat().st_size / 2**20, 3),
              *(round(statistics.median(col), 3) for col in zip(*samples)), sep=',')
    if failed:
        raise SystemExit('Failed checks for: ' + ', '.join(failed))


if __name__ == '__main__':
    main()
