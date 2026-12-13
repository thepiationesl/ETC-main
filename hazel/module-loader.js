import recursiveReadDir from './recursive-readdir.js';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function emitError(hazel, error) {
  if (hazel && typeof hazel.listenerCount === 'function' && hazel.listenerCount('error') > 0) {
    hazel.emit('error', error);
  } else {
    console.error(error);
  }
}

function emptyModuleList(loadType) {
  return loadType === 'init' ? [] : new Map();
}

export default async function loadDir(hazel, dirName, loadType) {
  if (loadType !== 'function' && loadType !== 'init') {
    const error = new Error('Unknown module load type: ' + JSON.stringify(loadType) + ' (expected "init" or "function").');
    emitError(hazel, error);
    return { moduleList: emptyModuleList(loadType), existError: true };
  }

  let existError = false;
  let tempFolder = '';
  let loadDirName = dirName;

  const debuggingMode = !!(hazel.mainConfig && hazel.mainConfig.hazel && hazel.mainConfig.hazel.debuggingMode);

  try {
    if (!debuggingMode) {
      // Copy the modules to a fresh temporary directory so that a reload
      // imports new file URLs instead of hitting Node's module cache.
      try {
        tempFolder = mkdtempSync(join(tmpdir(), 'etc-hazel-'));
        cpSync(dirName, tempFolder, { recursive: true });
        // The copy lives outside the project tree, so restore the two
        // things module resolution relied on in-tree: the ESM scope from
        // package.json ("type": "module") and bare-specifier lookup of
        // dependencies such as "ws" via node_modules.
        try {
          writeFileSync(join(tempFolder, 'package.json'), '{"type":"module"}\n', { encoding: 'utf-8', flag: 'wx' });
        } catch (ignored) {
          // The copied tree already had a package.json; keep it.
        }
        try {
          const projectDir = (hazel.mainConfig && hazel.mainConfig.baseDir) || dirname(resolve(dirName));
          symlinkSync(join(projectDir, 'node_modules'), join(tempFolder, 'node_modules'), 'junction');
        } catch (ignored) {
          // No node_modules to link (or already present); modules that
          // import dependencies will report the real error on import.
        }
        loadDirName = tempFolder;
      } catch (error) {
        emitError(hazel, error);
        console.error('Failed to copy module directory ' + dirName + ' to a temporary directory.');
        return { moduleList: emptyModuleList(loadType), existError: true };
      }
    }

    let filePaths;
    try {
      filePaths = recursiveReadDir(loadDirName);
    } catch (error) {
      emitError(hazel, error);
      console.error('Failed to read module directory ' + dirName + '.');
      return { moduleList: emptyModuleList(loadType), existError: true };
    }

    const moduleList = emptyModuleList(loadType);

    for (const filePath of filePaths) {
      // Skip files (or directories) whose name starts with '_', e.g.
      // helper modules that should not be loaded directly. Checked on
      // the path relative to the module directory so it works with both
      // '/' and '\\' separators and is not affected by the temp path.
      const relativeSegments = relative(loadDirName, filePath).split(/[\\/]/);
      if (relativeSegments.some((segment) => segment.startsWith('_'))) {
        continue;
      }
      if (!filePath.endsWith('.js') && !filePath.endsWith('.mjs')) {
        continue;
      }

      console.log('* Initializing ' + filePath + ' ...');
      let currentModule;
      try {
        currentModule = await import(pathToFileURL(filePath).href);
      } catch (error) {
        emitError(hazel, error);
        existError = true;
        continue;
      }

      if (typeof currentModule.run !== 'function') {
        emitError(hazel, new Error(filePath + ' should export a function named "run".'));
        existError = true;
        continue;
      }

      if (loadType === 'function' && typeof currentModule.name !== 'string') {
        emitError(hazel, new Error(filePath + ' should export a string named "name" as the function name.'));
        existError = true;
        continue;
      } else if (loadType === 'init' && typeof currentModule.priority !== 'number') {
        emitError(hazel, new Error(filePath + ' should export a number named "priority" to declare the priority of the module.'));
        existError = true;
        continue;
      }

      if (loadType === 'function') {
        if (moduleList.has(currentModule.name)) {
          console.warn('WARNING: duplicate function name "' + currentModule.name + '" from ' + filePath + '; the later module replaces the earlier one.');
        }
        moduleList.set(currentModule.name, currentModule);
      } else {
        moduleList.push(currentModule);
      }
    }

    if (loadType === 'init') {
      moduleList.sort((first, last) => first.priority - last.priority);
    }

    return { moduleList, existError };
  } finally {
    if (tempFolder) {
      try {
        rmSync(tempFolder, { recursive: true, force: true });
      } catch (error) {
        emitError(hazel, error);
      }
    }
  }
}
