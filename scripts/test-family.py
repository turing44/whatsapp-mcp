"""Prueba con Podman, pexpect y datos ficticios. Requiere ./familia preparar."""
from pathlib import Path
import json
import os
import pexpect
import secrets
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parents[1]
env = dict(os.environ, WA_ENGINE='podman', WA_STACK='watest-' + secrets.token_hex(5))
env.pop('COMPOSE_PROFILES', None)

def cli(*args, **opts):
    return subprocess.run(['./familia', *args], cwd=work, env=env, check=True, **opts)

def interact(args, prompts):
    with pexpect.spawn('./familia', args, cwd=str(work), env=env, encoding='utf-8', timeout=60) as p:
        for pattern, answer in prompts:
            p.expect(pattern)
            p.sendline(answer)
        p.expect(pexpect.EOF)
        if p.before.strip():
            print(p.before[-400:])
        p.close()
        assert p.exitstatus == 0

def podman(*args):
    return subprocess.check_output(['podman', *args], text=True).strip()

with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    shutil.copy2(root/'familia', work)
    # Sustituir solo el binario de túnel por un proceso que no publique nada.
    compose = (root/'compose.family.yaml').read_text()
    compose = '\n'.join('    image: docker.io/library/node:24-alpine' if 'image: docker.io/cloudflare' in line
                        else '    command: ["node","-e","process.on(\u0027SIGTERM\u0027,()=>process.exit());setTimeout(()=>{},300000)"]' if 'command: ["tunnel"' in line else line
                        for line in compose.splitlines())
    (work/'compose.family.yaml').write_text(compose+'\n')
    cli('configurar','wa.example.org')
    for name in ['ana','bea','export']:
        cli('crear', name)
        cli('agregar', name, 'casa', input=b'1234@g.us\n')
        config = work/'family-data'/'archives'/name/'config.json'
        assert not json.loads(config.read_text())['chats']['casa']['mcp']
        cli('permitir', name, 'casa')
        assert json.loads(config.read_text())['chats']['casa']['mcp']
    cli('ocultar','bea','casa')
    cli('retirar','bea','casa')
    # Una sesión incompleta no debe impedir arrancar el servicio ni revocar.
    for name in ['ana','bea']:
        (work/'family-data/sessions'/name/'enabled').touch()
    try:
        boot=cli('iniciar', stderr=subprocess.PIPE)
        assert b'receptor ana' in boot.stderr and b'receptor bea' in boot.stderr
        cli('pausar','ana')
        cli('pausar','bea')
        cli('estado')
        (work/'family-data/tunnel/token').write_text('solo para el contenedor de prueba')
        cli('iniciar')
        mcp = env['WA_STACK']+'-mcp'
        tunnel = env['WA_STACK']+'-tunnel'
        assert not podman('port', mcp)
        assert not podman('port', tunnel)
        assert {m['Destination'] for m in json.loads(podman('inspect', mcp))[0]['Mounts']
                if m['Type']=='bind'} == {'/archives','/app/private/mcp'}
        print('Red',podman('inspect','-f','{{.HostConfig.NetworkMode}}', tunnel))
        podman('exec', tunnel, 'node', '-e', """
            const http = require('node:http')
            for (const [path,host,status] of [['/','wa.example.org',200],['/mcp','wa.example.org',401],
              ['/','otro.example.org',421],['/healthz','127.0.0.1',200]]) {
              http.get({host:'127.0.0.1',port:8787,path,headers:{Host:host}},r=>{
                require('node:assert').strictEqual(r.statusCode,status)
              })
            }
        """)
        with pexpect.spawn('./familia', ['codigo','ana','chatgpt'], cwd=str(work), env=env, encoding='utf-8', timeout=30) as p:
            p.expect('Perfil autorizado: ana')
            p.expect('10 minutos')
            p.expect(pexpect.EOF)
            p.close()
            assert p.exitstatus == 0
        (work/'family-data/sessions/ana').rename(work/'family-data/sessions/aux')
        cli('revocar','ana')
        (work/'family-data/sessions/aux').rename(work/'family-data/sessions/ana')
        print('Enlace interno, Host, puertos y permisos verificados.')
    finally:
        cli('parar')
    (work/'family-data/sessions/export/session.sqlite').write_bytes(secrets.token_bytes(128))
    password = secrets.token_hex(32)
    interact(['copia'], [('passphrase.*:',password), ('[Cc]onfirm.*:',password)])
    backup, = work.glob('backups/*/copia.age')
    result = work/'prueba'
    interact(['restaurar',str(backup),str(result)], [('passphrase.*:',password)])
    for path in (work/'family-data').rglob('*'):
        if path.name.startswith('auth.sqlite'):
            assert not (result/path.relative_to(work)).exists()
        elif path.is_file() and not path.name.startswith('.'):
            assert (result/path.relative_to(work)).read_bytes() == path.read_bytes()
    assert not (result/'private').exists()
    assert os.access(result/'familia', os.X_OK)
    work = result
    cli('estado')
    for dockerfile, checks in [('Dockerfile','test -x ./wa && node src/cli.js help >/dev/null'),
                               ('Dockerfile.migration','test -x ./familia && test -r scripts/migration.sh')]:
        tag = 'localhost/'+env['WA_STACK']+'-build'
        podman('build','--pull=never','-q','-t',tag,'-f',str(result/dockerfile),str(result))
        try:
            podman('run','--rm','--read-only','--network=none','--user','1004:1004',
                   '--entrypoint','/bin/sh',tag,'-ec',checks)
        finally:
            podman('untag',tag,tag)
    print('Imágenes reconstruidas verificadas con UID 1004.')
    print('Copia cifrada y restauración familiar verificadas.')
