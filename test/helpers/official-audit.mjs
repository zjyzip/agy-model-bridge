// Live-audit comparison only. Production account/reference guards remain exact.
// 2.42 also exposes live quota reset timestamps in the remote-model catalogue.
export function compareOfficialAccountSnapshots(before, after) {
  const stable = [], resetTimes = [];
  const resetValue = (path, value) => path.endsWith('.seconds')
    ? typeof value === 'string' && /^-?\d+$/.test(value) || typeof value === 'number' && Number.isSafeInteger(value)
    : typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1e9;
  const visit = (a, b, path = '') => {
    if (Object.is(a, b)) return;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
      const clock = /^remoteCascadeModelConfigOverride\.clientModelConfigs\.\d+\.quotaInfo\.resetTime\.(?:seconds|nanos)$/.test(path) &&
        typeof a === typeof b && resetValue(path, a) && resetValue(path, b);
      (clock ? resetTimes : stable).push(path);
      return;
    }
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      visit(a[key], b[key], path ? `${path}.${key}` : key);
    }
  };
  visit(before, after);
  return {stable, resetTimes};
}
