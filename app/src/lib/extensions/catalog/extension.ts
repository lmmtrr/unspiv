import { Channel, invoke } from '@tauri-apps/api/core';
import { withTrailingSlash } from '../../base/url.js';
import { catalogState } from './state.svelte';
import CategoryFilter from './CategoryFilter.svelte';
import { exportVisibleEntries, exportVisibleSources } from './batchExport';
import { setHiddenCategories } from './categories';
import { UNCHANGED_CATEGORY } from '../../base/utils.js';
import { openDirectory } from '../../workbench/services/files.js';
import type { CatalogEntry, CatalogScene, OpenResult, StageResult } from './types';

const STAGED_KINDS: Record<string, (mainExt: string) => boolean> = {
  spine: (ext) => !ext.includes('meta.json') && !ext.includes('.moc') && !ext.includes('model'),
  live2d: (ext) => ext.includes('.moc') || ext.includes('.model3.json') || ext.includes('.model.json'),
  ugui: (ext) => ext.includes('meta.json'),
};

function iconOf(entry: CatalogEntry): string {
  if (entry.media) return entry.media;
  if (entry.kind === 'model3d') return entry.category === 'character' ? 'character' : 'model3d';
  return entry.kind;
}

function toScene(entry: CatalogEntry, folders: string[]): CatalogScene {
  return {
    name: (folders[entry.folder] ?? '') + entry.name,
    mainExt: '',
    atlasExt: '',
    files: [],
    isMerged: false,
    kind: entry.kind,
    category: entry.category,
    icon: iconOf(entry),
    catalogEntry: entry,
  };
}

export default {
  id: 'unspiv.catalog',

  activate(context, spive) {
    const { commands, model, notifications, i18n } = spive;
    const sub = (d) => context.subscriptions.add(d);
    i18n.registerMessages({
      en: { unityCnKeyRequired: '{count} files could not be read because the UnityCN key is missing or wrong. Set it in Settings', catalogScanned: '{count} items ({files} files, {ms} ms)', catalogMissing: '{count} dependencies were not found (textures may be missing).' },
      ja: { unityCnKeyRequired: 'UnityCN キーの未設定または誤りにより {count} 個のファイルを読み込めませんでした。設定から入力してください', catalogScanned: '{count} 件 ({files} ファイル, {ms} ms)', catalogMissing: '依存ファイルが {count} 件見つかりません (テクスチャが欠けることがあります)。' },
      ko: { unityCnKeyRequired: 'UnityCN 키가 없거나 잘못되어 파일 {count}개를 읽지 못했습니다. 설정에서 입력하세요', catalogScanned: '항목 {count}개 (파일 {files}개, {ms} ms)', catalogMissing: '의존 파일 {count}개를 찾을 수 없습니다 (텍스처가 빠질 수 있습니다).' },
      zh: { unityCnKeyRequired: '由于未设置 UnityCN 密钥或密钥错误,有 {count} 个文件无法读取。请在设置中输入', catalogScanned: '{count} 项 ({files} 个文件, {ms} ms)', catalogMissing: '有 {count} 个依赖文件未找到 (可能缺少纹理)。' },
      'zh-TW': { unityCnKeyRequired: '由於未設定 UnityCN 金鑰或金鑰錯誤,有 {count} 個檔案無法讀取。請在設定中輸入', catalogScanned: '{count} 項 ({files} 個檔案, {ms} ms)', catalogMissing: '有 {count} 個相依檔案找不到 (可能缺少紋理)。' },
    });
    i18n.registerMessages({
      en: { catalogExportSourcesTitle: 'Export Source Files of All Shown Items', catalogExportSourcesFailed: 'Exported {files} files, {failed} failed (see the log): {name}', catalogExportTitle: 'Export All Shown Items', catalogExportName: '{count} items', catalogExportDone: 'Exported {count} items ({files} files)', catalogExportNothing: 'No items to export.' },
      ja: { catalogExportSourcesTitle: '表示中の項目の元ファイルを一括エクスポート', catalogExportSourcesFailed: '{files} ファイルを書き出しました。{failed} 件は失敗しました (詳細はログ): {name}', catalogExportTitle: '表示中の項目を一括エクスポート', catalogExportName: '{count} 件', catalogExportDone: '{count} 件を書き出しました ({files} ファイル)', catalogExportNothing: '書き出す項目がありません。' },
      ko: { catalogExportSourcesTitle: '표시 중인 항목의 원본 파일 일괄 내보내기', catalogExportSourcesFailed: '파일 {files}개를 내보냈습니다. {failed}개는 실패했습니다 (자세한 내용은 로그): {name}', catalogExportTitle: '표시 중인 항목 일괄 내보내기', catalogExportName: '{count}개', catalogExportDone: '{count}개 항목을 내보냈습니다 (파일 {files}개)', catalogExportNothing: '내보낼 항목이 없습니다.' },
      zh: { catalogExportSourcesTitle: '批量导出显示中项目的原始文件', catalogExportSourcesFailed: '已导出 {files} 个文件,{failed} 个失败 (详见日志): {name}', catalogExportTitle: '批量导出显示中的项目', catalogExportName: '{count} 项', catalogExportDone: '已导出 {count} 项 ({files} 个文件)', catalogExportNothing: '没有可导出的项目。' },
      'zh-TW': { catalogExportSourcesTitle: '批次匯出顯示中項目的原始檔案', catalogExportSourcesFailed: '已匯出 {files} 個檔案,{failed} 個失敗 (詳見記錄): {name}', catalogExportTitle: '批次匯出顯示中的項目', catalogExportName: '{count} 項', catalogExportDone: '已匯出 {count} 項 ({files} 個檔案)', catalogExportNothing: '沒有可匯出的項目。' },
    });
    i18n.registerMessages({
      en: { catalogCategory_character: '3D characters', catalogCategory_model3d: 'Other 3D', catalogCategory_spine: 'Spine', catalogCategory_live2d: 'Live2D', catalogCategory_ugui: 'Unity UI (uGUI)', catalogCategory_image: 'Images', catalogCategory_sprite: 'Sprites', catalogCategory_monobehaviour: 'MonoBehaviour', catalogCategory_audio: 'Audio', catalogCategory_video: 'Video', catalogCategory_text: 'Text', catalogCategory_font: 'Fonts', catalogCategory_data: 'Data' },
      ja: { catalogCategory_character: '3Dキャラ', catalogCategory_model3d: 'その他の3D', catalogCategory_spine: 'Spine', catalogCategory_live2d: 'Live2D', catalogCategory_ugui: 'Unity UI (uGUI)', catalogCategory_image: '画像', catalogCategory_sprite: 'スプライト', catalogCategory_monobehaviour: 'MonoBehaviour', catalogCategory_audio: '音声', catalogCategory_video: '動画', catalogCategory_text: 'テキスト', catalogCategory_font: 'フォント', catalogCategory_data: 'データ' },
      ko: { catalogCategory_character: '3D 캐릭터', catalogCategory_model3d: '기타 3D', catalogCategory_spine: 'Spine', catalogCategory_live2d: 'Live2D', catalogCategory_ugui: 'Unity UI (uGUI)', catalogCategory_image: '이미지', catalogCategory_sprite: '스프라이트', catalogCategory_monobehaviour: 'MonoBehaviour', catalogCategory_audio: '오디오', catalogCategory_video: '동영상', catalogCategory_text: '텍스트', catalogCategory_font: '글꼴', catalogCategory_data: '데이터' },
      zh: { catalogCategory_character: '3D 角色', catalogCategory_model3d: '其他 3D', catalogCategory_spine: 'Spine', catalogCategory_live2d: 'Live2D', catalogCategory_ugui: 'Unity UI (uGUI)', catalogCategory_image: '图片', catalogCategory_sprite: '精灵', catalogCategory_monobehaviour: 'MonoBehaviour', catalogCategory_audio: '音频', catalogCategory_video: '视频', catalogCategory_text: '文本', catalogCategory_font: '字体', catalogCategory_data: '数据' },
      'zh-TW': { catalogCategory_character: '3D 角色', catalogCategory_model3d: '其他 3D', catalogCategory_spine: 'Spine', catalogCategory_live2d: 'Live2D', catalogCategory_ugui: 'Unity UI (uGUI)', catalogCategory_image: '圖片', catalogCategory_sprite: '精靈', catalogCategory_monobehaviour: 'MonoBehaviour', catalogCategory_audio: '音訊', catalogCategory_video: '影片', catalogCategory_text: '文字', catalogCategory_font: '字型', catalogCategory_data: '資料' },
    });
    i18n.registerMessages({
      en: { catalogCompareTitle: 'Compare with an older version folder', catalogCompareRunning: 'Comparing…', catalogCompareDone: 'Added {added} / changed {changed} / removed {removed}', catalogCompareNoList: 'Open a Unity / Unreal folder first.', catalogDiffChip: 'Diff', catalogDiffToggle: 'Show only items added or changed since the compared folder' },
      ja: { catalogCompareTitle: '旧バージョンのフォルダと比較', catalogCompareRunning: '比較しています…', catalogCompareDone: '追加 {added} / 変更 {changed} / 削除 {removed}', catalogCompareNoList: '先に Unity / Unreal のフォルダを開いてください。', catalogDiffChip: '差分', catalogDiffToggle: '比較したフォルダから追加・変更された項目だけを表示' },
      ko: { catalogCompareTitle: '이전 버전 폴더와 비교', catalogCompareRunning: '비교하는 중…', catalogCompareDone: '추가 {added} / 변경 {changed} / 삭제 {removed}', catalogCompareNoList: '먼저 Unity / Unreal 폴더를 여세요.', catalogDiffChip: '차이', catalogDiffToggle: '비교한 폴더 이후 추가·변경된 항목만 표시' },
      zh: { catalogCompareTitle: '与旧版本文件夹比较', catalogCompareRunning: '正在比较…', catalogCompareDone: '新增 {added} / 变更 {changed} / 删除 {removed}', catalogCompareNoList: '请先打开 Unity / Unreal 文件夹。', catalogDiffChip: '差异', catalogDiffToggle: '仅显示相对于比较文件夹新增或变更的项目' },
      'zh-TW': { catalogCompareTitle: '與舊版本資料夾比較', catalogCompareRunning: '正在比較…', catalogCompareDone: '新增 {added} / 變更 {changed} / 刪除 {removed}', catalogCompareNoList: '請先開啟 Unity / Unreal 資料夾。', catalogDiffChip: '差異', catalogDiffToggle: '僅顯示相對於比較資料夾新增或變更的項目' },
    });
    async function compareFolder() {
      const scenes: CatalogScene[] = (model.directories.files?.[model.directories.selectedDir] ?? []).filter((s: CatalogScene) => s.catalogEntry);
      if (scenes.length === 0) {
        notifications.show(i18n.t('catalogCompareNoList'), 'info');
        return;
      }
      const base = await openDirectory();
      if (!base) return;
      notifications.show(i18n.t('catalogCompareRunning'), 'info');
      try {
        const res = await invoke<{ added: string[]; changed: string[]; removed: string[] }>('catalog_compare', { base });
        const added = new Set(res.added);
        const changed = new Set(res.changed);
        for (const scene of scenes) {
          const id = scene.catalogEntry.id;
          scene.diffStatus = added.has(id) ? 'added' : changed.has(id) ? 'changed' : '';
        }
        catalogState.diffVersion++;
        const hidden: string[] = model.directories.hiddenCategories;
        setHiddenCategories(hidden.includes(UNCHANGED_CATEGORY) ? [...hidden] : [...hidden, UNCHANGED_CATEGORY]);
        notifications.show(i18n.t('catalogCompareDone', { added: res.added.length, changed: res.changed.length, removed: res.removed.length }), 'success', 8000);
        if (res.removed.length > 0) window.__UNSPIV_LOG__?.('info', `compare ${base}: removed ${res.removed.slice(0, 200).join(', ')}`);
      } catch (e) {
        notifications.show(i18n.describeError(e), 'error');
      }
    }
    function scenesOf(res: OpenResult | null): { rootDir: string; scenes: CatalogScene[] } | null {
      if (!res) return null;
      if (res.stats.keyErrors > 0) notifications.show(i18n.t('unityCnKeyRequired', { count: res.stats.keyErrors }), 'error', 8000);
      if (res.entries.length === 0) return null;
      const rootDir = withTrailingSlash(res.root);
      catalogState.root = res.root;
      catalogState.stats = res.stats;
      notifications.show(
        i18n.t('catalogScanned', { count: res.entries.length, files: res.stats.files, ms: res.stats.millis }),
        'success',
      );
      return { rootDir, scenes: res.entries.map((e) => toScene(e, res.folders)) };
    }
    sub(commands.registerCommand({ id: 'catalog.scenes', handler: scenesOf }));
    sub(commands.registerCommand({ id: 'catalog.exportVisible', menu: 'export', titleKey: 'catalogExportTitle', configurable: true, order: 35, handler: exportVisibleEntries }));
    sub(spive.keybindings.registerDefault({ command: 'catalog.exportVisible', key: 'b', when: 'modelLoaded' }));
    sub(commands.registerCommand({ id: 'catalog.exportVisibleSources', menu: 'export', titleKey: 'catalogExportSourcesTitle', configurable: true, order: 35.5, handler: exportVisibleSources }));
    sub(spive.keybindings.registerDefault({ command: 'catalog.exportVisibleSources', key: 'v', when: 'modelLoaded' }));
    sub(commands.registerCommand({ id: 'catalog.compareFolder', titleKey: 'catalogCompareTitle', configurable: true, order: 7, handler: compareFolder }));
    sub(spive.keybindings.registerDefault({ command: 'catalog.compareFolder', key: '', when: '!processing' }));
    sub(commands.registerCommand({
      id: 'catalog.setStageLimit',
      handler: (limit: number) => invoke('catalog_stage_limit', { limit: Math.max(0, Math.floor(limit) || 0) }),
    }));
    sub(model.registerSceneResolver(async (_dir: string, scene: CatalogScene, options?: { purpose?: string; onProgress?: (ratio: number) => void }) => {
      const entry = scene.catalogEntry;
      const accepts = entry && STAGED_KINDS[entry.kind];
      if (!accepts) return null;
      const onProgress = new Channel<number>();
      onProgress.onmessage = (ratio) => options?.onProgress?.(ratio);
      const res = await invoke<StageResult>('catalog_stage', { id: entry.id, pin: options?.purpose === 'view', onProgress });
      const candidates = res.scenes.filter((s) => accepts(s.mainExt ?? ''));
      const sceneStem = (name: string) => name.slice(name.lastIndexOf('/') + 1).toLowerCase();
      const wanted = entry.scene?.toLowerCase();
      const picked = (wanted && candidates.find((s) => sceneStem(s.name) === wanted)) || candidates[0] || res.scenes[0];
      if (!picked) throw new Error(`no ${entry.kind} model in ${entry.id}`);
      if (res.scenes.length > 1) {
        window.__UNSPIV_LOG__?.('info', `stage ${entry.id}: ${res.scenes.length} scenes (${res.scenes.map((s) => s.name + s.mainExt).join(', ')}), using ${picked.name}`);
      }
      return { dir: res.dir, scene: picked };
    }));
    sub(model.onDidLoadModel(() => {
      const entry = (model.currentScene() as CatalogScene | null)?.catalogEntry;
      if (entry && STAGED_KINDS[entry.kind] && entry.missingCount > 0) {
        notifications.show(i18n.t('catalogMissing', { count: entry.missingCount }), 'info');
      }
    }));
    sub(spive.views.registerView({
      id: 'catalog.categoryFilter',
      slot: 'sceneFilter.extra',
      order: 10,
      component: CategoryFilter,
    }));
  },
};
