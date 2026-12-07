"""Aceita versoes do OpenSSL com patch de mais de um digito (ex.: 3.5.10).

O oscrypto 1.3.0 detecta a versao com a regex \\d\\.\\d\\.\\d, que nao casa com 3.5.10 e derruba
o import do signify (usado pelo thrember). O OpenSSL 3.5.10 vem na imagem python:3.11-slim
atual. A troca so amplia a regex; a API usada pelo oscrypto e a mesma.
"""
from pathlib import Path
import glob

OLD = r"re.search('\\b(\\d\\.\\d\\.\\d[a-z]*)\\b', version_string)"
NEW = r"re.search('\\b(\\d+\\.\\d+\\.\\d+[a-z]*)\\b', version_string)"

files = glob.glob("/opt/ember/lib/python*/site-packages/oscrypto/_openssl/_libcrypto_c*.py")
if not files:
    raise SystemExit("oscrypto nao encontrado")
for name in files:
    path = Path(name)
    text = path.read_text(encoding="utf-8")
    if OLD not in text:
        raise SystemExit(f"regex nao encontrada em {name}")
    path.write_text(text.replace(OLD, NEW), encoding="utf-8")
    print(f"oscrypto: regex de versao corrigida em {name}")
