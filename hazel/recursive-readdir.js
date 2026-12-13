import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function readDir(baseDir, resultArray) {
  let dirResult;
  try {
    dirResult = readdirSync(baseDir, { encoding: 'utf-8', withFileTypes: true });
  } catch (error) {
    throw new Error('Failed to read directory ' + baseDir + ': ' + error.message, { cause: error });
  }

  // Sort for a deterministic module load order across filesystems.
  dirResult.sort((first, last) => (first.name < last.name ? -1 : first.name > last.name ? 1 : 0));

  dirResult.forEach((value) => {
    if (!value.isDirectory()) {
      resultArray.push(join(baseDir, value.name));
    } else {
      resultArray = readDir(join(baseDir, value.name), resultArray);
    }
  });

  return resultArray;
}

export default function recursiveReadDir(baseDir) {
  let stat;
  try {
    stat = statSync(baseDir);
  } catch (error) {
    throw new Error('Module directory does not exist or cannot be accessed: ' + baseDir + ' (' + error.message + ')', { cause: error });
  }
  if (!stat.isDirectory()) {
    throw new Error('Module path is not a directory: ' + baseDir);
  }
  return readDir(baseDir, []);
}
