let notifications = $state([]);
const timers = new Map();

export function getNotifications() {
  return notifications;
}

export function showNotification(message, type = 'error', duration = 3500) {
  const id = Date.now().toString() + Math.random().toString();
  notifications.push({ id, message, type, duration });
  releaseNotification(id);
}

export function holdNotification(id) {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

export function releaseNotification(id) {
  holdNotification(id);
  const notification = notifications.find((n) => n.id === id);
  if (!notification) return;
  timers.set(id, setTimeout(() => {
    timers.delete(id);
    const index = notifications.findIndex((n) => n.id === id);
    if (index !== -1) notifications.splice(index, 1);
  }, notification.duration));
}
