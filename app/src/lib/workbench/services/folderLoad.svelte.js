export const folderLoad = $state({ job: null, ratio: 0 });

let cancelBackend = () => {};

export function setFolderLoadCanceller(cancel) {
  cancelBackend = cancel;
}

export function beginFolderLoad() {
  const job = Symbol('folder');
  folderLoad.job = job;
  folderLoad.ratio = 0;
  return {
    get current() { return folderLoad.job === job; },
    update(ratio) {
      if (folderLoad.job === job) folderLoad.ratio = Math.max(folderLoad.ratio, ratio);
    },
    end() {
      if (folderLoad.job === job) folderLoad.job = null;
    },
  };
}

export function cancelFolderLoad() {
  if (!folderLoad.job) return;
  folderLoad.job = null;
  cancelBackend();
}
