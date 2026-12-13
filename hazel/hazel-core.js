import loadModule from './module-loader.js';
import EventEmitter from 'events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export default class Hazel extends EventEmitter {
  constructor(mainConfig) {
    super();
    this.mainConfig = mainConfig;
    this.loadedFunctions = new Map();

    // Register a default 'error' listener before anything can emit one,
    // so emit('error', ...) never throws and errors are never silent.
    // init/core/handle-error.js replaces this with the real handler.
    this.on('error', (error) => {
      console.error(error);
    });

    process.on('unhandledRejection', (error) => {
      this.#emitError(error);
    });
  }

  #core = {};
  #hold = {};
  #signalHandlersRegistered = false;
  #shuttingDown = false;

  #emitError(error) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    } else {
      console.error(error);
    }
  }

  async initialize(forceInit) {
    console.log('Initializing ' + (this.mainConfig.projectName || 'Hazel') + '...\n');
    this.#registerSignalHandlers();

    let modulesOk;
    try {
      modulesOk = await this.loadModules(forceInit);
    } catch (error) {
      this.#emitError(error);
      console.error('Failed to load modules; exiting.');
      process.exit(1);
    }

    if (!modulesOk) {
      if (!forceInit) {
        console.error('Module loading failed; exiting. (Use --force to start anyway.)');
        process.exit(1);
      }
      console.warn('WARNING: module loading reported errors; continuing because --force was given.');
    }

    // Await the static boot function and only report readiness after it
    // has actually finished. A boot failure is a startup failure.
    try {
      const moduleDirs = (this.mainConfig.hazel && this.mainConfig.hazel.moduleDirs) || {};
      if (typeof moduleDirs.staticDir !== 'string' || moduleDirs.staticDir === '') {
        throw new Error('config.json is missing hazel.moduleDirs.staticDir.');
      }
      const bootPath = join(this.mainConfig.baseDir || process.cwd(), moduleDirs.staticDir);
      const bootModule = await import(pathToFileURL(bootPath).href);
      if (typeof bootModule.default !== 'function') {
        throw new Error('Static boot module ' + bootPath + ' does not export a default function.');
      }
      await bootModule.default(this, this.#core, this.#hold);
    } catch (error) {
      this.#emitError(error);
      console.error('Static boot function failed; exiting.');
      process.exit(1);
    }

    console.log('√ Static function executed.');

    this.emit('initialized');
    console.log('==' + (this.mainConfig.projectName || 'Hazel') + ' Initialize Complete==');
  }

  async reloadModules(forceReload) {
    this.emit('reload-start');
    // A forced reload still really reloads; it only tolerates errors
    // while loading instead of aborting partway. The return value always
    // reflects whether the reload actually succeeded.
    let ok = false;
    try {
      ok = await this.loadModules(forceReload || false);
    } catch (error) {
      this.#emitError(error);
      ok = false;
    }
    if (ok) {
      this.emit('reload-complete');
    } else {
      this.emit('reload-failed');
      console.error('Module reload failed' + (forceReload ? ' (forced reload still reported errors)' : '') + '; see the errors above.');
    }
    return ok;
  }

  async runFunction(functionName, ...functionArgs) {
    if (!this.loadedFunctions.has(functionName)) {
      this.#emitError(new Error('The function name \'' + functionName + '\' do not exist.'));
      return false;
    }

    let result;
    let targetFunction = this.loadedFunctions.get(functionName).run;
    try {
      result = await targetFunction(this, this.#core, this.#hold, ...functionArgs);
    } catch (error) {
      this.#emitError(error);
      return false;
    }

    return result;
  }

  async loadModules(forceLoad) {
    const baseDir = this.mainConfig.baseDir || process.cwd();
    const moduleDirs = (this.mainConfig.hazel && this.mainConfig.hazel.moduleDirs) || {};
    if (typeof moduleDirs.initsDir !== 'string' || typeof moduleDirs.functionsDir !== 'string') {
      throw new Error('config.json is missing hazel.moduleDirs.initsDir / hazel.moduleDirs.functionsDir.');
    }

    // Make sure an 'error' listener exists before loading anything.
    if (this.listenerCount('error') === 0) {
      this.on('error', (error) => {
        console.error(error);
      });
    }

    let { moduleList: loadedInits, existError: initsExistError } = await loadModule(this, join(baseDir, moduleDirs.initsDir), 'init');
    if (!forceLoad && initsExistError) {
      return false;
    }

    // Inits re-register their listeners on every (re)load, so clear the
    // old ones first, then immediately restore a default error listener
    // before running any init code.
    this.removeAllListeners();
    this.on('error', (error) => {
      console.error(error);
    });

    // Snapshot #core before wiping it. If an init (or the function load
    // below) fails on a non-forced reload, restore the snapshot so the
    // still-running old functions keep the core API they were paired
    // with, instead of a half-rebuilt core. #core's identity is kept
    // (properties are deleted/reassigned on the same object) because
    // long-lived closures such as the app-config watcher capture it.
    const coreSnapshot = { ...this.#core };
    const restoreCoreSnapshot = () => {
      for (let property in this.#core) { delete this.#core[property]; }
      Object.assign(this.#core, coreSnapshot);
    };

    for (let property in this.#core) { delete this.#core[property]; }

    // Run inits sequentially in priority order and await each one, so a
    // failing init (e.g. an invalid app config) is reported here instead
    // of surfacing later as an unhandled rejection.
    for (const initFunction of loadedInits) {
      try {
        await initFunction.run(this, this.#core, this.#hold);
      } catch (error) {
        initsExistError = true;
        this.#emitError(error);
        console.error('An init module failed' + (forceLoad ? '; continuing because loading is forced.' : '; aborting module load.'));
        if (!forceLoad) {
          restoreCoreSnapshot();
          return false;
        }
      }
    }

    console.log('√ Initialize inits complete!\n');

    let { moduleList: loadedFunctions, existError: functionExistError } = await loadModule(this, join(baseDir, moduleDirs.functionsDir), 'function');
    if (!forceLoad && functionExistError) {
      // Keep the previously loaded functions instead of replacing them
      // with a partially loaded set, and restore the paired core too.
      restoreCoreSnapshot();
      return false;
    }

    this.loadedFunctions = loadedFunctions;

    console.log('√ Initialize functions complete!\n');

    return !(initsExistError || functionExistError);
  }

  #registerSignalHandlers() {
    if (this.#signalHandlersRegistered) {
      return;
    }
    this.#signalHandlersRegistered = true;
    process.on('SIGTERM', () => {
      this.#shutdown('SIGTERM');
    });
    process.on('SIGINT', () => {
      this.#shutdown('SIGINT');
    });
  }

  async #shutdown(signal) {
    if (this.#shuttingDown) {
      console.error('Received ' + signal + ' again; exiting immediately.');
      process.exit(0);
    }
    this.#shuttingDown = true;
    console.log('Received ' + signal + '; shutting down gracefully...');

    const forceTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out; exiting.');
      process.exit(0);
    }, 5000);
    if (typeof forceTimer.unref === 'function') {
      forceTimer.unref();
    }

    // Clear the heartbeat interval if boot stored a reference to it.
    for (const key of ['heartbeatInterval', 'wsHeartbeatInterval', 'heartbeatTimer', 'heartbeat', 'interval']) {
      const timer = this.#hold[key];
      if (timer) {
        if (Array.isArray(timer)) {
          timer.forEach((entry) => clearInterval(entry));
        } else {
          clearInterval(timer);
        }
      }
    }

    try {
      const wsServer = this.#hold.wsServer;
      if (wsServer) {
        if (wsServer.clients) {
          for (const client of wsServer.clients) {
            try {
              client.terminate();
            } catch (ignored) {
              // Client already gone; nothing to do.
            }
          }
        }
        await new Promise((resolve) => {
          try {
            wsServer.close(() => resolve());
          } catch (ignored) {
            resolve();
          }
        });
      }

      const httpServer = this.#hold.httpServer;
      if (httpServer && typeof httpServer.close === 'function') {
        await new Promise((resolve) => {
          try {
            httpServer.close(() => resolve());
          } catch (ignored) {
            resolve();
          }
        });
      }
    } catch (error) {
      console.error(error);
    }

    clearTimeout(forceTimer);
    process.exit(0);
  }
}
