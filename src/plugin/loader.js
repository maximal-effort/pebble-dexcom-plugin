'use strict';

var __loader = (function() {

var loader = {};

loader.packages = {};

loader.extpaths = ['?', '?.js', '?.json', '?/index.js'];

loader.basepath = function(path) {
  return path.replace(/[^\/]*$/, '');
};

var replace = function(a, regexp, b) {
  var z;
  do {
    z = a;
  } while (z !== (a = a.replace(regexp, b)));
  return z;
};

loader.normalize = function(path) {
  path = replace(path, /(?:(^|\/)\.?\/)+/g, '$1');
  path = replace(path, /[^\/]*\/\.\.\//, '');
  return path;
};

loader.require = function(path, requirer) {
  var module = loader.getPackage(path, requirer);
  if (!module) {
    throw new Error("Cannot find module '" + path + "'");
  }

  if (module.loaded) {
    return module.exports;
  }

  var require = function(childPath) { return loader.require(childPath, module); };

  module.exports = {};
  module.loaded = true;
  module.loader(module.exports, module, require);

  return module.exports;
};

loader.define = function(path, lineno, loadfun) {
  loader.packages[path] = {
    filename: path,
    lineno: lineno,
    loader: loadfun,
    loaded: false,
  };
};

loader.getPackage = function(path, requirer) {
  var module;
  if (requirer) {
    module = loader.getPackageAtPath(loader.basepath(requirer.filename) + path);
  }
  if (!module) {
    module = loader.getPackageAtPath(path);
  }
  return module;
};

loader.getPackageAtPath = function(path) {
  path = loader.normalize(path);

  var module;
  var extpaths = loader.extpaths;
  for (var i = 0, ii = extpaths.length; !module && i < ii; ++i) {
    var filepath = extpaths[i].replace('?', path);
    module = loader.packages[filepath];
  }
  return module;
};

return loader;

})();
