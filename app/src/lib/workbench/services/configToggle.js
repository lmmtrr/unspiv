export function toggleConfigWithNotice(spive, key, titleKey) {
  const on = !spive.config.get(key);
  spive.config.set(key, on);
  spive.notifications.showNotification(`${spive.i18n.t(titleKey)}: ${on ? 'ON' : 'OFF'}`, 'info', 1500);
}
