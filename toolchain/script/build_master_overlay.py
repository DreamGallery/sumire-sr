#!/usr/bin/env python3
"""Phase A2 — build the client-side master overlay.

Consumes `phaseA2/out/master_overlay_spec.json` (written by the master updater,
`fastify-api/src/services/masterUpdater/spec.ts`) and copies the affected master
SQLCipher partitions, rewriting the rows named by the spec. The spec is generic:
each table lists encoded rows plus, for field-level `set`s, the encoding of the
pristine row they were derived from.

The patched partitions land in `phaseA2/blobs_overlay/<sha256>` and are indexed
by `phaseA2/out/master_overlay.json`. The server advertises them from Master:Get.

Every row with `originalData` is checked against the pristine blob before it is
replaced: a mismatch means the Node encoder and the blob disagree ("encoder
drift"), and the build fails instead of shipping a row that differs from the
structured master beyond the overridden fields.

Requires: sqlcipher3 (Python). The manifest crypto key is only used in a PRAGMA
statement and is never printed.
"""
import base64
import hashlib
import json
import os
import shutil
import sys
import tempfile

import sqlcipher3.dbapi2 as dbi

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(SCRIPT_DIR))
BASE = os.path.join(os.environ.get('SUMIRE_DATA_DIR') or REPO_ROOT, 'phaseA2')
sys.path.insert(0, SCRIPT_DIR)

import master_blob as mb  # noqa: E402

SPEC = f'{BASE}/out/master_overlay_spec.json'
INDEX = f'{BASE}/out/master_overlay.json'
OUT_DIR = f'{BASE}/blobs_overlay'


def fail(message):
    print(f'master overlay: {message}', file=sys.stderr)
    sys.exit(1)


def open_table(path, crypto_key):
    con = dbi.connect(path)
    con.execute(f"PRAGMA key = \"x'{crypto_key}'\"")
    return con


def row_key_text(key):
    return '/'.join(f'{name}={key.get(name)!r}' for name in key)


def read_row(con, table, key_columns, key):
    where = ' AND '.join(f'{column} = ?' for column in key_columns)
    params = tuple(key.get(column) for column in key_columns)
    return con.execute(f'SELECT data FROM {table} WHERE {where}', params).fetchone()


def upsert_row(con, table, key_columns, key, data):
    where = ' AND '.join(f'{column} = ?' for column in key_columns)
    params = tuple(key.get(column) for column in key_columns)
    cur = con.execute(f'UPDATE {table} SET data = ? WHERE {where}', (data, *params))
    if cur.rowcount == 0:
        columns = ', '.join([*key_columns, 'data'])
        marks = ', '.join('?' for _ in range(len(key_columns) + 1))
        con.execute(f'INSERT INTO {table} ({columns}) VALUES ({marks})', (*params, data))


def remove_index_and_blobs():
    """Turn the overlay off: no index, no blobs."""
    if os.path.exists(INDEX):
        os.remove(INDEX)
    if os.path.isdir(OUT_DIR):
        for name in os.listdir(OUT_DIR):
            path = os.path.join(OUT_DIR, name)
            if os.path.isfile(path):
                os.remove(path)
    print('master overlay: no overrides; overlay off')


def load_spec():
    try:
        with open(SPEC) as f:
            return json.load(f)
    except FileNotFoundError:
        fail(f'{SPEC} is missing; run `npm run master:overlay` from fastify-api')
    except json.JSONDecodeError as error:
        fail(f'{SPEC} is not valid JSON: {error}')


def is_current(spec):
    try:
        with open(INDEX) as f:
            index = json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return False
    if index.get('specHash') != spec.get('specHash'):
        return False
    packs = index.get('packs')
    if not isinstance(packs, list):
        return False
    for pack in packs:
        path = os.path.join(OUT_DIR, str(pack.get('fileName', '')))
        try:
            size = os.path.getsize(path)
        except OSError:
            return False
        if size != pack.get('fileSize'):
            return False
    return True


def build_partition(table, rows, manifest, tables_meta):
    part = mb.partition(manifest, table)
    if part is None:
        fail(f'manifest has no {table} partition')
    meta = tables_meta.get(table) or {}
    key_columns = list((meta.get('columns') or [])[:-1])
    if not key_columns:
        fail(f'tables.json has no key columns for {table}')
    source = mb.blob_path(table)
    if not os.path.exists(source):
        fail(f'master blob {source} is missing')

    fd, tmp = tempfile.mkstemp(prefix='_master_overlay_', suffix='.db', dir=BASE)
    os.close(fd)
    try:
        shutil.copy2(source, tmp)
        con = open_table(tmp, part['cryptoKey'])
        try:
            for row in rows:
                original_b64 = row.get('originalData')
                if original_b64 is None:
                    continue
                key = row.get('key') or {}
                original = base64.b64decode(original_b64)
                existing = read_row(con, table, key_columns, key)
                if existing is None or bytes(existing[0]) != original:
                    fail(
                        f'{table} {row_key_text(key)}: master row does not match '
                        'the structured master row (encoder drift)'
                    )
            for row in rows:
                upsert_row(
                    con,
                    table,
                    key_columns,
                    row.get('key') or {},
                    base64.b64decode(row.get('data') or ''),
                )
            con.commit()
        finally:
            con.close()

        # Verify every patched row reads back byte for byte.
        con = open_table(tmp, part['cryptoKey'])
        try:
            for row in rows:
                key = row.get('key') or {}
                existing = read_row(con, table, key_columns, key)
                expected = base64.b64decode(row.get('data') or '')
                if existing is None or bytes(existing[0]) != expected:
                    fail(f'{table} {row_key_text(key)}: patched row did not persist')
        finally:
            con.close()

        blob = open(tmp, 'rb').read()
        file_name = hashlib.sha256(blob).hexdigest()
        os.makedirs(OUT_DIR, exist_ok=True)
        os.replace(tmp, os.path.join(OUT_DIR, file_name))
        return {'type': table, 'fileName': file_name, 'fileSize': len(blob)}
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def write_index(index):
    os.makedirs(os.path.dirname(INDEX), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix='_master_overlay_index_', suffix='.json', dir=os.path.dirname(INDEX))
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(json.dumps(index, indent=1) + '\n')
        os.replace(tmp, INDEX)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def main():
    spec = load_spec()
    tables = spec.get('tables') or {}
    rows_by_table = {table: rows for table, rows in tables.items() if rows}
    if not rows_by_table:
        remove_index_and_blobs()
        return

    if is_current(spec):
        print('master overlay: unchanged')
        return

    manifest, tables_meta = mb.load_manifest()
    packs = [build_partition(table, rows_by_table[table], manifest, tables_meta) for table in sorted(rows_by_table)]

    write_index({'specHash': spec.get('specHash'), 'packs': packs})

    keep = {pack['fileName'] for pack in packs}
    if os.path.isdir(OUT_DIR):
        for name in os.listdir(OUT_DIR):
            path = os.path.join(OUT_DIR, name)
            if os.path.isfile(path) and name not in keep:
                os.remove(path)

    print(f'master overlay: built {len(packs)} partitions')


if __name__ == '__main__':
    main()
