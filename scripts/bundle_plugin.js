'use strict';

const fs = require('node:fs');
const path = require('node:path');

const LOADER_FILENAME = 'loader.js';
const ALLOWED_EXTENSIONS = new Set(['.js', '.json']);

function toPosixPath(relpath) {
  return relpath.split(path.sep).join('/');
}

function compareCodePoints(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function collectPluginFiles(rootDir, currentDir = rootDir, results = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectPluginFiles(rootDir, fullPath, results);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const relpath = toPosixPath(path.relative(rootDir, fullPath));
    if (relpath === LOADER_FILENAME) {
      continue;
    }
    const ext = path.extname(relpath);
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      continue;
    }
    results.push({ fullPath, relpath });
  }
  return results;
}

function countNewlines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      count += 1;
    }
  }
  return count;
}

function buildPluginBundle(options = {}) {
  const projectRoot = options.projectRoot || path.resolve(__dirname, '..');
  const srcDir = options.srcDir || path.join(projectRoot, 'src', 'plugin');
  const outputPath = options.outputPath || path.join(projectRoot, 'plugin.js');
  const loaderPath = path.join(srcDir, LOADER_FILENAME);

  const loaderSource = fs.readFileSync(loaderPath, 'utf8');
  const files = collectPluginFiles(srcDir).sort((a, b) =>
    compareCodePoints(a.relpath, b.relpath)
  );

  const chunks = [];
  let lineno = 1;

  chunks.push(loaderSource);
  lineno += countNewlines(loaderSource) + 1;

  const modules = [];
  for (const file of files) {
    let body = fs.readFileSync(file.fullPath, 'utf8');
    if (file.relpath.endsWith('.json')) {
      body = `module.exports = ${body};`;
    }
    const wrapped = `__loader.define(${JSON.stringify(file.relpath)}, ${lineno}, function(exports, module, require) {\n${body}\n});`;
    chunks.push(wrapped);
    lineno += countNewlines(wrapped) + 1;
    modules.push(file.relpath);
  }

  chunks.push('__loader.require("index");');

  const content = `${chunks.join('\n')}\n`;
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, content, 'utf8');

  return {
    outputPath,
    modules,
    bytes: Buffer.byteLength(content, 'utf8'),
    content,
  };
}

if (require.main === module) {
  const result = buildPluginBundle();
  process.stdout.write(
    `Bundled ${result.modules.length} module(s) into ${path.relative(process.cwd(), result.outputPath)} (${result.bytes} bytes)\n`
  );
}

module.exports = { buildPluginBundle };
