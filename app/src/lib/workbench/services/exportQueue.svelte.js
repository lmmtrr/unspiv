const COMPLETED_MS = 5000;

export const exportQueue = $state({
  items: [],
  lockCount: 0,

  get isProcessing() {
    return this.items.some(i => i.status === 'processing');
  },

  add(item) {
    this.items.push(item);
  },

  remove(id) {
    this.items = this.items.filter(i => i.id !== id);
  },

  updateProgress(id, progress) {
    const item = this.items.find(i => i.id === id);
    if (item) item.progress = progress;
  },

  updateStatus(id, status) {
    const item = this.items.find(i => i.id === id);
    if (item) {
      item.status = status;
      if (status === 'completed') {
        setTimeout(() => {
          this.remove(id);
        }, COMPLETED_MS);
      }
    }
  },

  updateWorker(id, worker) {
    const item = this.items.find(i => i.id === id);
    if (item) item.worker = worker;
  },

  updateCancelHandler(id, onCancel) {
    const item = this.items.find(i => i.id === id);
    if (item) item.onCancel = onCancel;
  },
});
