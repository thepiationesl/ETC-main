// 频率限制器，可以判断一个 IP 的请求频率是否过高，
// 也可以显示全局的频率
//
// 存储：hold.rateRecords 是 Map（boot.js 初始化），不再用普通对象，
// 避免 __proto__ 之类键污染、也便于清扫。分数封顶 1000000，
// 衰减到可忽略的旧记录会被惰性清扫，Map 不会无限增长。

const MAX_SCORE = 1000000;
const MAX_RECORDS = 50000;
const SWEEP_INTERVAL_MS = 60000;
const NEGLIGIBLE_SCORE = 0.001;

var lastRateTime = 0;
var lastSweepTime = 0;

export async function run(hazel, core, hold) {
  function limiterConfig() {
    const config = (core.config && core.config.rateLimiter) || {};
    return {
      halfScoreTime: (Number.isFinite(config.halfScoreTime) && config.halfScoreTime > 0)
        ? config.halfScoreTime : 30000,
      limit: (Number.isFinite(config.limit) && config.limit > 0) ? config.limit : 26,
      globalTimeRange: (Number.isFinite(config.globalTimeRange) && config.globalTimeRange > 0)
        ? config.globalTimeRange : 10000
    };
  }

  // 确保 hold.rateRecords 是 Map；旧的普通对象（热重载前的残留）迁移过来
  function ensureRecords() {
    if (hold.rateRecords instanceof Map) { return hold.rateRecords; }
    const records = new Map();
    if (hold.rateRecords && typeof hold.rateRecords === 'object') {
      for (const key of Object.keys(hold.rateRecords)) {
        const record = hold.rateRecords[key];
        if (record && Number.isFinite(record.score) && Number.isFinite(record.lastRateTime)) {
          records.set(key, {
            score: Math.min(Math.max(record.score, 0), MAX_SCORE),
            lastRateTime: record.lastRateTime
          });
        }
      }
    }
    hold.rateRecords = records;
    return records;
  }
  ensureRecords();

  function decayedScore(record, now, halfScoreTime) {
    const elapsed = Math.max(0, now - record.lastRateTime);
    if (elapsed === 0) { return record.score; }
    return record.score * Math.pow(2, -elapsed / halfScoreTime);
  }

  // 清扫衰减到可忽略的旧记录
  function sweep(now, halfScoreTime) {
    lastSweepTime = now;
    const records = ensureRecords();
    for (const [key, record] of records) {
      if (!record || !Number.isFinite(record.score) ||
          decayedScore(record, now, halfScoreTime) < NEGLIGIBLE_SCORE) {
        records.delete(key);
      }
    }
  }

  // 检查一个 IP 的状态。语义保持兼容：返回 true 表示已超限。
  core.checkAddress = function (remoteAddress, score) {
    const { halfScoreTime, limit } = limiterConfig();
    const records = ensureRecords();
    const now = Date.now();
    // 分键口径与连接计数一致：IPv6 按 /64 聚合（core.limitKey，utility.js），
    // 同一 /64 内换地址不能重置频率分数
    const key = (typeof core.limitKey === 'function')
      ? core.limitKey(remoteAddress)
      : ((typeof remoteAddress === 'string' && remoteAddress !== '')
        ? remoteAddress : 'unknown');
    const addedScore = Number.isFinite(score) ? Math.min(Math.max(score, 0), MAX_SCORE) : 0;

    // 惰性清扫：每分钟最多扫一次；记录数逼近上限时强制扫
    if (now - lastSweepTime >= SWEEP_INTERVAL_MS || records.size >= MAX_RECORDS) {
      sweep(now, halfScoreTime);
    }

    let record = records.get(key);
    if (!record) {
      if (records.size >= MAX_RECORDS) {
        // 清扫后仍满：淘汰最久未更新的记录（Map 迭代序即插入/更新序），
        // 保证内存有界，而不是拒绝所有新地址或无限增长。
        for (const oldestKey of records.keys()) {
          records.delete(oldestKey);
          if (records.size < MAX_RECORDS) { break; }
        }
      }
      record = { score: 0, lastRateTime: now };
    } else {
      record.score = decayedScore(record, now, halfScoreTime);
      // 重新插入以维护“最近更新在后”的顺序，供上面的淘汰使用
      records.delete(key);
    }

    record.score = Math.min(record.score + addedScore, MAX_SCORE);
    record.lastRateTime = now;
    records.set(key, record);

    return record.score >= limit;
  }

  // 计入全局频率
  core.increaseGlobalRate = function () {
    const { globalTimeRange } = limiterConfig();
    let thisTime = Date.now();
    if (!Number.isFinite(hold.perviousRate) || hold.perviousRate < 0) {
      hold.perviousRate = 0;
    }

    if (lastRateTime === 0 || thisTime <= lastRateTime) {
      // 首次调用或时钟回拨：不做除法，避免 NaN/Infinity 污染估计值
      hold.perviousRate += 1;
    } else if ((thisTime - lastRateTime) < globalTimeRange) {
      hold.perviousRate = hold.perviousRate * (1 - ((thisTime - lastRateTime) / globalTimeRange)) + 1;
    } else {
      hold.perviousRate = globalTimeRange / (thisTime - lastRateTime);
    }

    lastRateTime = thisTime;
    return;
  }

  // 返回服务器的估计全局频率 单位：次每分钟
  core.getFrequency = function () {
    const { globalTimeRange } = limiterConfig();
    const rate = Number.isFinite(hold.perviousRate) ? hold.perviousRate : 0;
    return rate * (60000 / globalTimeRange);
  }
}

export const priority = 3;
