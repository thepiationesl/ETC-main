export async function run(hazel, core, hold) {
  if (!hold.stats || typeof hold.stats !== 'object') {
    hold.stats = Object.create(null);
  }

  function adjust(key, delta) {
    // 只接受正常字符串键，拒绝原型链相关的键名
    if (typeof key !== 'string' || key === '' ||
        key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return;
    }
    if (!Number.isFinite(hold.stats[key])) { hold.stats[key] = 0; }
    hold.stats[key] += delta;
  }

  core.increaseState = function (key) {
    adjust(key, 1);
  }

  core.decreaseState = function (key) {
    adjust(key, -1);
  }
}

export const priority = 32;
