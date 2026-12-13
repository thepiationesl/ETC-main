// 用于管理 /config/config.json 文件，一个可能需要经常修改的配置文件
//
// Loading is strict: a missing file, invalid JSON or an invalid schema
// throws, which aborts startup with exit code 1 (see hazel/hazel-core.js).
// The config is never silently replaced with {}.
//
// Secrets can be provided through the environment instead of the file:
// ROOT_PASSCODE, TRIP_SALT, AUTH_SALT, CLIENT_SALT, BOT_SALT. Environment
// values override file values and are applied before validation, so the
// final core.config always contains them. The config file path itself can
// be overridden with ETC_APP_CONFIG (absolute, or relative to baseDir).

import { chmodSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SALT_ENV_VARS = {
  trip: 'TRIP_SALT',
  auth: 'AUTH_SALT',
  client: 'CLIENT_SALT',
  bot: 'BOT_SALT',
};
const LEVEL_NAMES = ['root', 'admin', 'bot', 'member', 'user', 'guest'];
const LIST_NAMES = ['adminList', 'memberList', 'botList'];
const RATE_LIMITER_FIELDS = ['globalTimeRange', 'halfScoreTime', 'limit'];
const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function resolveConfigPath(hazel) {
  const baseDir = hazel.mainConfig.baseDir || process.cwd();
  if (process.env.ETC_APP_CONFIG) {
    return resolve(baseDir, process.env.ETC_APP_CONFIG);
  }
  if (hazel.mainConfig.appConfigPath) {
    return resolve(baseDir, hazel.mainConfig.appConfigPath);
  }
  return join(baseDir, hazel.mainConfig.appConfigDir || '/config/config.json');
}

// Reads, environment-merges and validates the app config. Throws an Error
// with a clear reason on any problem; never returns a partial config.
function loadConfig(configPath, hazel) {
  let raw;
  try {
    raw = readFileSync(configPath, { encoding: 'utf-8' });
  } catch (error) {
    throw new Error('Cannot read app config file ' + configPath + ': ' + error.message, { cause: error });
  }

  // 配置文件含密钥：权限不是 0600 时警告并尝试收紧（失败只警告，
  // 不拒绝加载，避免把存量部署卡死在启动期）。
  try {
    const mode = statSync(configPath).mode & 0o777;
    if (mode !== 0o600) {
      console.warn('WARNING: app config file ' + configPath + ' has permissions ' +
        mode.toString(8).padStart(3, '0') + ' (expected 600); it contains secrets. ' +
        'Attempting to chmod 600.');
      try {
        chmodSync(configPath, 0o600);
      } catch (chmodError) {
        console.warn('WARNING: failed to chmod 600 ' + configPath + ': ' + chmodError.message);
      }
    }
  } catch (ignored) {
    // stat 失败（文件刚被替换等）不影响后续解析
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    // 不透传 JSON 解析错误原文（可能含配置文件内容片段/密钥）：
    // 只报告路径与出错位置（position / line / column 数字）。
    const message = (error && error.message) || '';
    const position = /position (\d+)/.exec(message);
    const lineColumn = /line (\d+) column (\d+)/.exec(message);
    let location = '';
    if (lineColumn) {
      location = ' at line ' + lineColumn[1] + ' column ' + lineColumn[2];
    } else if (position) {
      location = ' at position ' + position[1];
    }
    throw new Error('App config file ' + configPath + ' is not valid JSON' + location + '.');
  }
  if (!isPlainObject(config)) {
    throw new Error('App config file ' + configPath + ' must contain a JSON object.');
  }

  // Remember the file-provided secrets so saveConfig can avoid persisting
  // environment-provided secrets back into the file.
  const fileSecrets = { rootPasscode: config.rootPasscode, salts: {} };
  if (isPlainObject(config.salts)) {
    for (const key of Object.keys(SALT_ENV_VARS)) {
      fileSecrets.salts[key] = config.salts[key];
    }
  }
  const envOverridden = { rootPasscode: false, salts: {} };

  // Environment secrets override file values, before validation.
  if (process.env.ROOT_PASSCODE) {
    config.rootPasscode = process.env.ROOT_PASSCODE;
    envOverridden.rootPasscode = true;
  }
  if (!isPlainObject(config.salts)) {
    config.salts = {};
  }
  for (const [key, envName] of Object.entries(SALT_ENV_VARS)) {
    if (process.env[envName]) {
      config.salts[key] = process.env[envName];
      envOverridden.salts[key] = true;
    }
  }

  const problems = [];

  if (typeof config.rootPasscode !== 'string' || config.rootPasscode === '') {
    problems.push('"rootPasscode" must be a non-empty string (or set the ROOT_PASSCODE environment variable)');
  }
  for (const [key, envName] of Object.entries(SALT_ENV_VARS)) {
    if (typeof config.salts[key] !== 'string' || config.salts[key] === '') {
      problems.push('"salts.' + key + '" must be a non-empty string (or set the ' + envName + ' environment variable)');
    }
  }

  if (!isPlainObject(config.level)) {
    problems.push('"level" must be an object with numeric levels for: ' + LEVEL_NAMES.join(', '));
  } else {
    for (const name of LEVEL_NAMES) {
      if (typeof config.level[name] !== 'number' || !Number.isFinite(config.level[name])) {
        problems.push('"level.' + name + '" must be a number');
      }
    }
    for (const [name, value] of Object.entries(config.level)) {
      if (!LEVEL_NAMES.includes(name) && (typeof value !== 'number' || !Number.isFinite(value))) {
        problems.push('"level.' + name + '" must be a number');
      }
    }
    // 等级顺序校验：各命令的 requiredLevel 是写死的数值门槛
    // （user 1 / member 2 / admin 4 / root 10），level 配置必须与之
    // 自洽，否则会出现成员够不着成员命令、普通用户越权等问题。
    // 不满足时拒绝加载（热重载时保留旧配置）。
    const level = config.level;
    if (LEVEL_NAMES.every((name) => typeof level[name] === 'number' && Number.isFinite(level[name]))) {
      const ordered =
        level.guest < 1 && 1 <= level.user && level.user < 2 &&
        2 <= level.member && level.member <= level.bot && level.bot < 4 &&
        4 <= level.admin && level.admin < 10 && 10 <= level.root;
      if (!ordered) {
        problems.push('"level" must satisfy guest < 1 <= user < 2 <= member <= bot < 4 <= admin < 10 <= root ' +
          '(got guest=' + level.guest + ', user=' + level.user + ', member=' + level.member +
          ', bot=' + level.bot + ', admin=' + level.admin + ', root=' + level.root + ')');
      }
    }
  }

  for (const name of LIST_NAMES) {
    if (!Array.isArray(config[name])) {
      problems.push('"' + name + '" must be an array');
    } else {
      config[name].forEach((entry, index) => {
        if (typeof entry !== 'string') {
          problems.push('"' + name + '[' + index + ']" must be a string');
        }
      });
    }
  }

  if (!isPositiveNumber(config.dataMaximumLength)) {
    problems.push('"dataMaximumLength" must be a positive number');
  }

  if (!isPlainObject(config.rateLimiter)) {
    problems.push('"rateLimiter" must be an object with positive numeric fields: ' + RATE_LIMITER_FIELDS.join(', '));
  } else {
    for (const field of RATE_LIMITER_FIELDS) {
      if (!isPositiveNumber(config.rateLimiter[field])) {
        problems.push('"rateLimiter.' + field + '" must be a positive number');
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(
      'Invalid app config in ' + configPath + ':\n  - ' + problems.join('\n  - ') +
      '\nFix the file (see config/config.example.json) or provide the secrets via environment variables ' +
      '(ROOT_PASSCODE, TRIP_SALT, AUTH_SALT, CLIENT_SALT, BOT_SALT).'
    );
  }

  // Refuse the well-known shipped defaults unless explicitly allowed for
  // loopback-only local development.
  const insecureDefaults = [];
  if (config.rootPasscode === 'root') {
    insecureDefaults.push('"rootPasscode" is the default "root"');
  }
  for (const key of Object.keys(SALT_ENV_VARS)) {
    if (config.salts[key].startsWith('TEMPORARY')) {
      insecureDefaults.push('"salts.' + key + '" is a TEMPORARY default');
    }
  }
  if (insecureDefaults.length > 0) {
    const host = (hazel.mainConfig && hazel.mainConfig.host) || '127.0.0.1';
    // behindReverseProxy 时即使绑回环也等于对外暴露（代理转发进来），
    // 不允许用不安全默认密钥。
    const behindReverseProxy = !!(hazel.mainConfig && hazel.mainConfig.behindReverseProxy);
    const allowed = process.env.ETC_ALLOW_INSECURE_DEFAULTS === '1' &&
      LOOPBACK_HOSTS.includes(host) && !behindReverseProxy;
    if (!allowed) {
      throw new Error(
        'Refusing to start with insecure default secrets in ' + configPath + ': ' + insecureDefaults.join('; ') + '. ' +
        'Set real secrets in the file or via environment variables (ROOT_PASSCODE, TRIP_SALT, AUTH_SALT, CLIENT_SALT, BOT_SALT). ' +
        'For loopback-only local development you may set ETC_ALLOW_INSECURE_DEFAULTS=1 with host 127.0.0.1, ::1 or localhost and behindReverseProxy off.'
      );
    }
    console.warn('================================================================');
    console.warn('WARNING: starting with INSECURE DEFAULT SECRETS because');
    console.warn('ETC_ALLOW_INSECURE_DEFAULTS=1, host ' + host + ' is loopback-only and behindReverseProxy is off.');
    console.warn('Insecure defaults in use: ' + insecureDefaults.join('; ') + '.');
    console.warn('Do NOT expose this server beyond your own machine.');
    console.warn('================================================================');
  }

  // 密钥最小长度提醒：<12 字符只警告不拒绝（避免卡死存量部署），
  // 但短口令/盐可被离线爆破，应尽快更换。只报字段名，不报值。
  const shortSecrets = [];
  if (config.rootPasscode.length < 12) {
    shortSecrets.push('"rootPasscode"');
  }
  for (const key of Object.keys(SALT_ENV_VARS)) {
    if (config.salts[key].length < 12) {
      shortSecrets.push('"salts.' + key + '"');
    }
  }
  if (shortSecrets.length > 0) {
    console.warn('WARNING: secret(s) shorter than 12 characters in ' + configPath + ': ' +
      shortSecrets.join(', ') + '. Please use longer random values.');
  }

  return { config, fileSecrets, envOverridden };
}

export async function run(hazel, core, hold) {
  const configPath = resolveConfigPath(hazel);

  // Initial load: any failure throws and aborts startup (exit code 1).
  let loaded;
  try {
    loaded = loadConfig(configPath, hazel);
  } catch (error) {
    console.error('Failed to load app config: ' + error.message);
    throw error;
  }
  core.config = loaded.config;

  // Watcher state lives on hold so it survives module reloads: the file
  // watcher is registered only once per config path, and the closures
  // below always operate on the current core.config.
  if (!isPlainObject(hold.__appConfigState)) {
    hold.__appConfigState = {
      watcher: null,
      watcherPath: null,
      reloadTimer: null,
      rewatchTimer: null,
      fileSecrets: null,
      envOverridden: null,
    };
  }
  const state = hold.__appConfigState;
  state.fileSecrets = loaded.fileSecrets;
  state.envOverridden = loaded.envOverridden;

  // 保存配置文件: atomic write (temp file + rename) with mode 0o600.
  // Returns true on success, false (and logs) on failure.
  core.saveConfig = function () {
    const configToSave = JSON.parse(JSON.stringify(core.config || {}));
    // Do not persist environment-provided secrets into the file; restore
    // the values that were in the file for those fields.
    if (state.envOverridden && state.fileSecrets) {
      if (state.envOverridden.rootPasscode) {
        configToSave.rootPasscode = state.fileSecrets.rootPasscode !== undefined ? state.fileSecrets.rootPasscode : '';
      }
      if (isPlainObject(configToSave.salts)) {
        for (const key of Object.keys(SALT_ENV_VARS)) {
          if (state.envOverridden.salts && state.envOverridden.salts[key]) {
            configToSave.salts[key] = state.fileSecrets.salts && state.fileSecrets.salts[key] !== undefined
              ? state.fileSecrets.salts[key]
              : '';
          }
        }
      }
    }

    const tempPath = configPath + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 1000000000);
    try {
      writeFileSync(tempPath, JSON.stringify(configToSave, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
      renameSync(tempPath, configPath);
      try {
        chmodSync(configPath, 0o600);
      } catch (ignored) {
        // The temp file already had mode 0o600; rename preserves it.
      }
      return true;
    } catch (error) {
      try {
        rmSync(tempPath, { force: true });
      } catch (ignored) {
        // Nothing else we can do about the leftover temp file.
      }
      console.error('Failed to save app config to ' + configPath + ': ' + error.message);
      if (typeof hazel.listenerCount === 'function' && hazel.listenerCount('error') > 0) {
        hazel.emit('error', error);
      }
      return false;
    }
  };

  // Already watching this exact file (e.g. after a module reload).
  if (state.watcher && state.watcherPath === configPath) {
    return;
  }
  if (state.watcher) {
    try {
      state.watcher.close();
    } catch (ignored) {
      // Watcher already closed.
    }
    state.watcher = null;
  }
  state.watcherPath = configPath;

  const scheduleReload = () => {
    if (state.reloadTimer) {
      clearTimeout(state.reloadTimer);
    }
    state.reloadTimer = setTimeout(() => {
      state.reloadTimer = null;
      try {
        const reloaded = loadConfig(configPath, hazel);
        // Only replace the live config after the new one validated.
        core.config = reloaded.config;
        state.fileSecrets = reloaded.fileSecrets;
        state.envOverridden = reloaded.envOverridden;
        console.log('App config reloaded from ' + configPath + '.');
        // 让在线会话按新配置重新校准权限（名单/等级变化即时生效）；
        // 该函数由会话模块提供，防御性调用：缺失或抛错都不影响配置本身。
        try {
          core.recalibrateSessions?.('config-reload');
        } catch (recalibrateError) {
          console.error('WARNING: recalibrateSessions after config reload failed: ' +
            ((recalibrateError && recalibrateError.message) || String(recalibrateError)));
        }
      } catch (error) {
        console.error('WARNING: app config reload failed; keeping the previous configuration. ' + error.message);
        if (typeof hazel.listenerCount === 'function' && hazel.listenerCount('error') > 0) {
          hazel.emit('error', error);
        }
      }
    }, 300);
  };

  const scheduleRewatch = () => {
    if (state.rewatchTimer) {
      return;
    }
    state.rewatchTimer = setTimeout(() => {
      state.rewatchTimer = null;
      if (!state.watcher && state.watcherPath === configPath) {
        startWatch();
      }
    }, 300);
    if (typeof state.rewatchTimer.unref === 'function') {
      state.rewatchTimer.unref();
    }
  };

  const startWatch = () => {
    let watcher;
    try {
      watcher = watch(configPath, { encoding: 'utf-8' }, (eventType) => {
        if (eventType === 'change') {
          scheduleReload();
        } else if (eventType === 'rename') {
          // The file was replaced (e.g. by saveConfig's atomic rename)
          // or removed; the old watcher follows the old inode, so
          // re-hang it on the new file and reload.
          try {
            watcher.close();
          } catch (ignored) {
            // Watcher already closed.
          }
          if (state.watcher === watcher) {
            state.watcher = null;
          }
          scheduleReload();
          scheduleRewatch();
        }
      });
    } catch (error) {
      console.error('WARNING: cannot watch app config ' + configPath + ': ' + error.message);
      scheduleRewatch();
      return;
    }
    state.watcher = watcher;
    watcher.on('error', (error) => {
      console.error('WARNING: app config watcher error: ' + error.message);
      try {
        watcher.close();
      } catch (ignored) {
        // Watcher already closed.
      }
      if (state.watcher === watcher) {
        state.watcher = null;
      }
      scheduleRewatch();
    });
  };

  startWatch();
}

export const priority = 1;
