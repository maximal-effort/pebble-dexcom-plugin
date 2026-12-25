'use strict';

var secretRedactorMod = require('./secret_redactor');
var SecretRedactor = secretRedactorMod.SecretRedactor;
var RedactingLogger = secretRedactorMod.RedactingLogger;
var DexcomApiContract = require('./dexcom_api_contract').DexcomApiContract;
var HttpTransport = require('./http_transport').HttpTransport;
var ReachabilityGuard = require('./reachability_guard').ReachabilityGuard;
var CredentialVault = require('./credential_vault').CredentialVault;
var SyncTelemetryStore = require('./sync_telemetry_store').SyncTelemetryStore;
var DexcomShareClient = require('./dexcom_share_client').DexcomShareClient;
var DexcomAuthFlow = require('./dexcom_auth_flow').DexcomAuthFlow;
var GlucoseRingCache = require('./glucose_ring_cache').GlucoseRingCache;
var GlucoseSyncService = require('./glucose_sync_service').GlucoseSyncService;
var GlucoseSourcePresenter = require('./glucose_source_presenter').GlucoseSourcePresenter;
var PluginSourceController = require('./plugin_source_controller').PluginSourceController;
var PluginActionController = require('./plugin_action_controller').PluginActionController;
var PluginConfigController = require('./plugin_config_controller').PluginConfigController;

function readGlobal(getter) {
  try {
    return getter();
  } catch (e) {
    return null;
  }
}

function createPluginRuntime(deps) {
  deps = deps || {};

  var pebbleApi = deps.pebble || readGlobal(function () { return typeof Pebble !== 'undefined' ? Pebble : null; });
  var storage = deps.localStorage || readGlobal(function () { return typeof localStorage !== 'undefined' ? localStorage : null; });
  var secureStorage = deps.secureStorage || (pebbleApi && pebbleApi.secureStorage) || null;
  var permissionsPort = deps.permissions !== undefined
    ? deps.permissions
    : ((pebbleApi && pebbleApi.permissions) ? pebbleApi.permissions : null);
  var fetchFn = deps.fetch || readGlobal(function () { return typeof fetch === 'function' ? fetch : null; });
  var consoleLike = deps.console || readGlobal(function () { return typeof console !== 'undefined' ? console : null; });
  var clock = deps.clock || { now: function () { return Date.now(); } };

  var redactor = deps.redactor || new SecretRedactor();
  var logger = deps.logger || new RedactingLogger(consoleLike, redactor);
  var contract = deps.contract || new DexcomApiContract();
  var http = deps.http || new HttpTransport({
    fetchFn: fetchFn,
    redactor: redactor
  });
  var reach = deps.reach || new ReachabilityGuard({
    contract: contract,
    permissionsPort: permissionsPort
  });
  var vault = deps.vault || new CredentialVault({
    secureStorage: secureStorage,
    contract: contract,
    logger: logger
  });
  var telemetry = deps.telemetry || new SyncTelemetryStore({
    storage: storage
  });
  var client = deps.client || new DexcomShareClient({
    contract: contract,
    http: http
  });
  var authFlow = deps.authFlow || new DexcomAuthFlow({
    client: client,
    clock: clock
  });
  var cache = deps.cache || new GlucoseRingCache({
    storage: storage
  });
  var sync = deps.sync || new GlucoseSyncService({
    vault: vault,
    telemetry: telemetry,
    authFlow: authFlow,
    client: client,
    cache: cache,
    reach: reach,
    clock: clock,
    logger: logger,
    redactor: redactor,
    contract: contract
  });
  var presenter = deps.presenter || new GlucoseSourcePresenter({
    apiVersionShort: contract.displayVersion
  });
  var host = deps.host || {
    refreshSources: function (keys) {
      if (pebbleApi && typeof pebbleApi.refreshSources === 'function') {
        pebbleApi.refreshSources(keys);
      }
    }
  };
  var sourceController = deps.sourceController || new PluginSourceController({
    sync: sync,
    presenter: presenter,
    clock: clock,
    redactor: redactor,
    logger: logger
  });
  var actionController = deps.actionController || new PluginActionController({
    sync: sync,
    redactor: redactor,
    logger: logger
  });
  var configController = deps.configController || new PluginConfigController({
    sync: sync,
    presenter: presenter,
    reach: reach,
    host: host,
    contract: contract,
    clock: clock,
    redactor: redactor,
    logger: logger
  });

  function handleSource(request, respond) {
    return sourceController.handleSource(request, respond);
  }

  function handleAction(request, respond) {
    return actionController.handleAction(request, respond);
  }

  function handleConfig(message, respond) {
    return configController.handleMessage(message, respond);
  }

  function register() {
    if (!pebbleApi) {
      return;
    }
    if (typeof pebbleApi.registerSourceHandler === 'function') {
      pebbleApi.registerSourceHandler(handleSource);
    }
    if (typeof pebbleApi.registerActionHandler === 'function') {
      pebbleApi.registerActionHandler(handleAction);
    }
    if (typeof pebbleApi.registerConfigHandler === 'function') {
      pebbleApi.registerConfigHandler(handleConfig);
    }
  }

  return {
    redactor: redactor,
    logger: logger,
    contract: contract,
    http: http,
    reach: reach,
    vault: vault,
    telemetry: telemetry,
    client: client,
    authFlow: authFlow,
    cache: cache,
    sync: sync,
    presenter: presenter,
    sourceController: sourceController,
    actionController: actionController,
    configController: configController,
    handleSource: handleSource,
    handleAction: handleAction,
    handleConfig: handleConfig,
    register: register
  };
}

var bootPebble = readGlobal(function () { return typeof Pebble !== 'undefined' ? Pebble : null; });
if (bootPebble &&
    (typeof bootPebble.registerSourceHandler === 'function' ||
     typeof bootPebble.registerConfigHandler === 'function' ||
     typeof bootPebble.registerActionHandler === 'function')) {
  var runtime = createPluginRuntime();
  runtime.register();
}

module.exports = {
  createPluginRuntime: createPluginRuntime
};
