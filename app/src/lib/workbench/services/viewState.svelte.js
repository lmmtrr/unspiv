export const SCALE_MAX = 16;
export const SCALE_MIN = 0.125;

let viewport = $state({
  width: typeof window !== 'undefined' ? window.innerWidth : 1200,
  height: typeof window !== 'undefined' ? window.innerHeight : 800,
});

let transform = $state({ scale: 1, moveX: 0, moveY: 0, rotate: 0, orbitX: 0, orbitY: 0 });

export const viewState = {
  get viewport() { return viewport; },
  set viewport(v) { viewport = v; },
  get transform() { return transform; },
  set transform(v) { transform = v; },
  SCALE_MAX,
  SCALE_MIN,

  resetTransform() {
    transform = { scale: 1, moveX: 0, moveY: 0, rotate: 0, orbitX: 0, orbitY: 0 };
  },
};
