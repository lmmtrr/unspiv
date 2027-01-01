import { AssetsRenderer } from './AssetsRenderer';

const STYLE = `
.unspiv-assets { position: absolute; inset: 0; display: flex; gap: 12px; box-sizing: border-box;
  padding: 96px calc(var(--sidebar-width) + 14px); color: #eee; font: 13px/1.4 system-ui, sans-serif; }
.unspiv-assets.full { padding: 0; }
.unspiv-assets-view { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.unspiv-assets-stage { flex: 1; min-height: 0; position: relative; display: flex; align-items: center; justify-content: center; overflow: visible; }
.unspiv-assets-stage pre { align-self: stretch; flex: 1; margin: 0; overflow: auto; background: rgba(0,0,0,.6); border-radius: 6px;
  padding: 8px 10px; font: 12px/1.45 ui-monospace, Consolas, monospace; white-space: pre-wrap; word-break: break-all; user-select: text;
  cursor: text; outline: none; padding-left: 22px; }
.unspiv-assets-stage .image { display: block; position: static !important; max-width: 100%; max-height: 100%; transform-origin: center; }
.unspiv-assets-stage audio { width: min(560px, 100%); }
.unspiv-assets-stage video, .unspiv-assets-stage .image.fit { width: 100%; height: 100%; object-fit: contain; }
.unspiv-hex { align-self: stretch; flex: 1; min-width: 0; display: flex; flex-direction: column; background: rgba(0,0,0,.6); border-radius: 6px;
  font: 12px/18px ui-monospace, Consolas, monospace; }
.unspiv-hex-head { display: flex; gap: 2ch; padding: 8px 10px 4px 22px; color: #999; white-space: pre; overflow: hidden; cursor: default; user-select: none; }
.unspiv-hex-head span { flex: none; }
.unspiv-hex-scroll { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; }
.unspiv-hex-body { position: sticky; top: 0; display: flex; gap: 2ch; padding: 0 10px 0 22px; overflow: hidden; outline: none; }
.unspiv-assets-stage .unspiv-hex pre { flex: none; align-self: auto; margin: 0; padding: 0; background: none; border-radius: 0; font: inherit;
  white-space: pre; word-break: normal; overflow: hidden; user-select: none; }
.unspiv-assets-stage .unspiv-hex .unspiv-hex-offset { color: #999; cursor: default; }
.unspiv-hex .sel { background: rgba(255,255,255,.4); }
.unspiv-hex .sel-dim { background: rgba(255,255,255,.15); }
.unspiv-assets-stage .font-sample { align-self: stretch; flex: 1; overflow: auto; background: rgba(0,0,0,.6); border-radius: 6px;
  padding: 12px 16px; display: flex; flex-direction: column; gap: 18px; line-height: 1.3; white-space: pre-wrap; word-break: break-all; outline: none; user-select: text; }
.unspiv-assets-info { position: absolute; left: calc(var(--sidebar-width) + var(--tool-strip-width) + 14px); top: 14px; pointer-events: none; user-select: none;
  font-size: var(--ui-font-size); text-shadow: var(--text-shadow); white-space: nowrap; }
.unspiv-assets-info:empty { display: none; }
.unspiv-assets-stage .message { background: rgba(0,0,0,.55); border-radius: 6px; padding: 10px 14px; cursor: default; }
`;

const THUMBNAIL_MEDIA = ['image', 'sprite'];

export default {
  id: 'unspiv.assetView',

  activate(context, spive) {
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.appendChild(style);
    context.subscriptions.add({ dispose: () => style.remove() });
    spive.contextKeys.createKey('assetExport', '');
    spive.contextKeys.createKey('assetFrames', false);
    context.subscriptions.add(spive.model.onDidLoadModel(() => {
      const renderer = spive.model.renderer;
      if (renderer instanceof AssetsRenderer) renderer.updateExportKey();
    }));
    spive.i18n.registerMessages({
      en: { assetsExportNothing: 'Nothing to export for this asset.', hexCopyTooLarge: 'Selection is too large to copy (max {max}).' },
      ja: { assetsExportNothing: 'このアセットには書き出せる中身がありません。', hexCopyTooLarge: '選択範囲が大きすぎてコピーできません (最大 {max})。' },
      ko: { assetsExportNothing: '이 에셋에는 내보낼 내용이 없습니다.', hexCopyTooLarge: '선택 범위가 너무 커서 복사할 수 없습니다 (최대 {max}).' },
      zh: { assetsExportNothing: '此资源没有可导出的内容。', hexCopyTooLarge: '选择范围过大，无法复制 (最多 {max})。' },
      'zh-TW': { assetsExportNothing: '此資源沒有可匯出的內容。', hexCopyTooLarge: '選取範圍過大，無法複製 (最多 {max})。' },
    });
    context.subscriptions.add(
      spive.renderers.registerProvider({
        id: 'assets',
        order: 6,
        canHandle: (scene) => scene.kind === 'assets',
        create: (isExport: boolean) => new AssetsRenderer(isExport),
        preload: false,
        thumbnail: { accepts: (scene) => scene.binaryFile?.media === 'image' || scene.binaryFile?.container === 'usm' || scene.binaryFile?.container === 'bk2' || THUMBNAIL_MEDIA.includes(scene.catalogEntry?.media) },
        exportToRoot: true,
        async exportModel(_dir: string, _scene: unknown, renderer: AssetsRenderer, targetDir: string) {
          const file = await renderer.exportCurrent(targetDir);
          if (!file) spive.notifications.show(spive.i18n.t('assetsExportNothing'), 'info');
          return !!file;
        },
      }),
    );
  },
};
