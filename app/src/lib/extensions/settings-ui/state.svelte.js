let open = $state(true);
let tab = $state('general');

export const settingsUiState = {
  get open() { return open; },
  set open(v) { open = v; },
  get tab() { return tab; },
  set tab(v) { tab = v; },
};
