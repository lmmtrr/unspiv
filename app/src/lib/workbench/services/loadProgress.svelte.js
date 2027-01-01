const SHOW_DELAY_MS = 300;

export const loadProgress = $state({ owner: null, ratio: null, label: '' });

let claims = 0;

export function claimLoadProgress(owner, label, ratio = 0) {
  claims++;
  loadProgress.owner = owner;
  loadProgress.label = label;
  loadProgress.ratio = ratio;
}

export function releaseLoadProgress(owner) {
  if (loadProgress.owner !== owner) return;
  loadProgress.owner = null;
  loadProgress.ratio = null;
}

export function trackLoadProgress(label) {
  const owner = Symbol('load');
  const startClaims = ++claims;
  let ratio = null;
  let currentLabel = label;
  const timer = setTimeout(() => {
    if (claims === startClaims) claimLoadProgress(owner, currentLabel, ratio);
  }, SHOW_DELAY_MS);
  return {
    update(nextRatio, nextLabel = currentLabel) {
      ratio = nextRatio === null ? null : Math.max(ratio ?? 0, nextRatio);
      currentLabel = nextLabel;
      if (loadProgress.owner !== owner) return;
      loadProgress.ratio = ratio;
      loadProgress.label = currentLabel;
    },
    end() {
      clearTimeout(timer);
      releaseLoadProgress(owner);
    },
  };
}
