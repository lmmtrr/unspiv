let open = $state(false);

export const sceneGridState = {
  get open() { return open; },
  set open(v) { open = v; },
  onOpenChange: null,
};
