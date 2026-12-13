import HazelCore from './hazel/hazel-core.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

// Resolve everything relative to this file's directory (baseDir),
// never relative to the process working directory.
const baseDir = dirname(fileURLToPath(import.meta.url));
const mainConfigPath = join(baseDir, 'config.json');

function fail(message) {
  console.error(message);
  process.exit(1);
}

let mainConfig;
try {
  mainConfig = JSON.parse(readFileSync(mainConfigPath, { encoding: 'utf-8', flag: 'r' }));
} catch (error) {
  fail('Failed to load config.json from ' + mainConfigPath + ': ' + (error && error.message ? error.message : error));
}

if (!mainConfig || typeof mainConfig !== 'object' || Array.isArray(mainConfig)) {
  fail('config.json at ' + mainConfigPath + ' must contain a JSON object.');
}

mainConfig.baseDir = baseDir;

if (typeof mainConfig.host !== 'string' || mainConfig.host === '') {
  mainConfig.host = '127.0.0.1';
}
if (!mainConfig.hazel || typeof mainConfig.hazel !== 'object' || Array.isArray(mainConfig.hazel)) {
  mainConfig.hazel = {};
}
if (typeof mainConfig.hazel.debuggingMode !== 'boolean') {
  mainConfig.hazel.debuggingMode = false;
}

// --- Environment overrides -------------------------------------------------
// PORT, HOST, LOG_DIR, BEHIND_REVERSE_PROXY and ETC_APP_CONFIG are merged
// into mainConfig here. Secret overrides (ROOT_PASSCODE, TRIP_SALT,
// AUTH_SALT, CLIENT_SALT, BOT_SALT) are applied by init/core/app-config.js
// on top of config/config.json before validation, so the final core.config
// always contains the environment-provided values.

if (process.env.PORT !== undefined && process.env.PORT !== '') {
  const port = Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail('Invalid PORT environment variable: ' + JSON.stringify(process.env.PORT) + ' (expected an integer between 0 and 65535).');
  }
  mainConfig.port = port;
}
if (!Number.isInteger(mainConfig.port) || mainConfig.port < 0 || mainConfig.port > 65535) {
  fail('Invalid "port" in config.json: ' + JSON.stringify(mainConfig.port) + ' (expected an integer between 0 and 65535, or set the PORT environment variable).');
}

if (process.env.HOST !== undefined && process.env.HOST !== '') {
  mainConfig.host = process.env.HOST;
}

if (process.env.LOG_DIR !== undefined && process.env.LOG_DIR !== '') {
  mainConfig.logDir = process.env.LOG_DIR;
}
if (typeof mainConfig.logDir === 'string' && mainConfig.logDir !== '') {
  // Relative log directories are relative to baseDir, not the CWD.
  mainConfig.logDir = resolve(baseDir, mainConfig.logDir);
}

if (process.env.BEHIND_REVERSE_PROXY !== undefined && process.env.BEHIND_REVERSE_PROXY !== '') {
  const value = process.env.BEHIND_REVERSE_PROXY.trim().toLowerCase();
  if (value === '1' || value === 'true') {
    mainConfig.behindReverseProxy = true;
  } else if (value === '0' || value === 'false') {
    mainConfig.behindReverseProxy = false;
  } else {
    fail('Invalid BEHIND_REVERSE_PROXY environment variable: ' + JSON.stringify(process.env.BEHIND_REVERSE_PROXY) + ' (expected 1/true or 0/false).');
  }
}

if (process.env.ETC_APP_CONFIG !== undefined && process.env.ETC_APP_CONFIG !== '') {
  // Absolute paths are used as-is; relative paths are relative to baseDir.
  mainConfig.appConfigPath = resolve(baseDir, process.env.ETC_APP_CONFIG);
}

const hazel = new HazelCore(mainConfig);

try {
  await hazel.initialize(process.argv.includes('--force'));
} catch (error) {
  console.error('Failed to initialize ' + (mainConfig.projectName || 'server') + ':');
  console.error(error);
  process.exit(1);
}
