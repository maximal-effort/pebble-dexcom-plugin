#
# Build rules for Pebble Dexcom Plugin: a pbw holding only the plugin's
# script (and its config page), with nothing to install on the watch.
#
import json
import os

top = '.'
out = 'build'


def _bundle_plugin(project_root):
    src_dir = os.path.join(project_root, 'src', 'plugin')
    loader_path = os.path.join(src_dir, 'loader.js')
    output_path = os.path.join(project_root, 'plugin.js')

    with open(loader_path, 'r', encoding='utf-8') as f:
        loader_source = f.read()

    files = []
    for dirpath, dirnames, filenames in os.walk(src_dir):
        dirnames[:] = sorted(dirnames)
        for filename in filenames:
            full_path = os.path.join(dirpath, filename)
            relpath = os.path.relpath(full_path, src_dir).replace(os.sep, '/')
            if relpath == 'loader.js':
                continue
            if not (relpath.endswith('.js') or relpath.endswith('.json')):
                continue
            files.append((relpath, full_path))

    files.sort(key=lambda item: item[0])

    chunks = [loader_source]
    lineno = 1 + loader_source.count('\n') + 1

    for relpath, full_path in files:
        with open(full_path, 'r', encoding='utf-8') as f:
            body = f.read()
        if relpath.endswith('.json'):
            body = 'module.exports = {0};'.format(body)
        wrapped = '__loader.define({0}, {1}, function(exports, module, require) {{\n{2}\n}});'.format(
            json.dumps(relpath),
            lineno,
            body,
        )
        chunks.append(wrapped)
        lineno += wrapped.count('\n') + 1

    chunks.append('__loader.require("index");')

    content = '\n'.join(chunks) + '\n'
    with open(output_path, 'w', encoding='utf-8') as f:
        f.write(content)


def options(ctx):
    ctx.load('pebble_sdk')


def configure(ctx):
    ctx.load('pebble_sdk')


def build(ctx):
    ctx.load('pebble_sdk')
    _bundle_plugin(ctx.path.abspath())
    ctx.pbl_bundle(binaries=[])
