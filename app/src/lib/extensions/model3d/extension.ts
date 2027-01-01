import { Model3dRenderer } from './Model3dRenderer';
import { state } from './uv/state';
import { asShaderStyle } from './uv/shader_style';
import ShaderSelector from './ShaderSelector.svelte';
import CameraFollowSelector from './CameraFollowSelector.svelte';
import { asFollowMode } from './uv/camera_follow';
import { toggleConfigWithNotice } from '../../workbench/services/configToggle.js';

export default {
  id: 'unspiv.model3d',

  activate(context, spive) {
    spive.i18n.registerMessages({
      en: { model3dFollow: '[3D] Camera follow', model3dFollowAuto: 'Auto', model3dFollowAlways: 'Always follow', model3dFollowFixed: 'Fixed', model3dLevelFog: '[Unreal] Show map fog', shortcutToggleLevelFog: '[Unreal] Toggle Map Fog', model3dLevelLights: '[Unreal] Light maps with their own lights', shortcutToggleLevelLights: '[Unreal] Toggle Map Lights', model3dSection: 'Section', model3dSlot: 'Slot', model3dWholeMontage: 'Everything in order', model3dShader: '[3D] Shader', model3dShaderOriginal: 'Original', model3dShaderCel: 'Cel', model3dShaderSoft: 'Soft', model3dShaderReal: 'Realistic', model3dShotCamera: '[Unity] View through the Timeline camera', shortcutToggleShotCamera: '[Unity] Toggle Timeline Camera', model3dNeedsMappings: 'These packages use unversioned properties. Put the .usmap file of the game in the dropped folder.', model3dNoClip: 'No animation clips in this file.', model3dNoMesh: 'No meshes found in this model.', model3dMissing: '{count} dependencies were not found.', model3dProgressOpen: 'Reading files', model3dProgressBuild: 'Building meshes', model3dDynamicBone: '[3D] Enable physics', shortcutToggleDynamicBone: '[3D] Toggle Physics', model3dFootIk: '[Unity] Foot IK for humanoid animations', model3dOutline: '[3D] Show outlines', shortcutToggleOutline: '[3D] Toggle Outlines' },
      ja: { model3dFollow: '[3D] カメラの追従', model3dFollowAuto: '自動', model3dFollowAlways: '常に追う', model3dFollowFixed: '固定', model3dLevelFog: '[Unreal] マップのフォグを表示', shortcutToggleLevelFog: '[Unreal] マップのフォグの切替', model3dLevelLights: '[Unreal] マップを配置されたライトで照らす', shortcutToggleLevelLights: '[Unreal] マップのライトの切替', model3dSection: '再生する部分', model3dSlot: 'スロット', model3dWholeMontage: '全体を順に再生', model3dShader: '[3D] シェーダー', model3dShaderOriginal: 'オリジナル', model3dShaderCel: 'セル', model3dShaderSoft: 'ソフト', model3dShaderReal: 'リアル', model3dShotCamera: '[Unity] Timeline の演出カメラで見る', shortcutToggleShotCamera: '[Unity] 演出カメラの切替', model3dNeedsMappings: 'このパッケージは unversioned properties で保存されています。ゲームの .usmap をドロップしたフォルダに置いてください。', model3dNoClip: 'このファイルにアニメーションクリップがありません。', model3dNoMesh: 'このモデルにメッシュが見つかりません。', model3dMissing: '依存ファイルが {count} 件見つかりません。', model3dProgressOpen: 'ファイルを読み込み中', model3dProgressBuild: 'メッシュを作成中', model3dDynamicBone: '[3D] 物理演算を有効にする', shortcutToggleDynamicBone: '[3D] 物理演算の切替', model3dFootIk: '[Unity] ヒューマノイドの足 IK を使う', model3dOutline: '[3D] 輪郭線を表示する', shortcutToggleOutline: '[3D] 輪郭線の切替' },
      ko: { model3dFollow: '[3D] 카메라 추적', model3dFollowAuto: '자동', model3dFollowAlways: '항상 추적', model3dFollowFixed: '고정', model3dLevelFog: '[Unreal] 맵 안개 표시', shortcutToggleLevelFog: '[Unreal] 맵 안개 전환', model3dLevelLights: '[Unreal] 맵에 배치된 조명 사용', shortcutToggleLevelLights: '[Unreal] 맵 조명 전환', model3dSection: '재생할 구간', model3dSlot: '슬롯', model3dWholeMontage: '전체 순서대로 재생', model3dShader: '[3D] 셰이더', model3dShaderOriginal: '원본', model3dShaderCel: '셀', model3dShaderSoft: '소프트', model3dShaderReal: '리얼', model3dShotCamera: '[Unity] Timeline 연출 카메라로 보기', shortcutToggleShotCamera: '[Unity] 연출 카메라 전환', model3dNeedsMappings: '이 패키지는 unversioned properties로 저장되었습니다. 게임의 .usmap 파일을 드롭한 폴더에 넣어 주세요.', model3dNoClip: '이 파일에 애니메이션 클립이 없습니다.', model3dNoMesh: '이 모델에서 메시를 찾을 수 없습니다.', model3dMissing: '의존 파일 {count}개를 찾을 수 없습니다.', model3dProgressOpen: '파일 읽는 중', model3dProgressBuild: '메시 생성 중', model3dDynamicBone: '[3D] 물리 연산 사용', shortcutToggleDynamicBone: '[3D] 물리 연산 전환', model3dFootIk: '[Unity] 휴머노이드 발 IK 사용', model3dOutline: '[3D] 윤곽선 표시', shortcutToggleOutline: '[3D] 윤곽선 전환' },
      zh: { model3dFollow: '[3D] 镜头跟随', model3dFollowAuto: '自动', model3dFollowAlways: '始终跟随', model3dFollowFixed: '固定', model3dLevelFog: '[Unreal] 显示地图的雾', shortcutToggleLevelFog: '[Unreal] 切换地图的雾', model3dLevelLights: '[Unreal] 使用地图自带的灯光', shortcutToggleLevelLights: '[Unreal] 切换地图灯光', model3dSection: '播放段落', model3dSlot: '插槽', model3dWholeMontage: '按顺序播放全部', model3dShader: '[3D] 着色器', model3dShaderOriginal: '原始', model3dShaderCel: '赛璐璐', model3dShaderSoft: '柔和', model3dShaderReal: '写实', model3dShotCamera: '[Unity] 使用 Timeline 演出镜头', shortcutToggleShotCamera: '[Unity] 切换演出镜头', model3dNeedsMappings: '这些包使用 unversioned properties 保存。请将游戏的 .usmap 文件放在拖入的文件夹中。', model3dNoClip: '此文件中没有动画剪辑。', model3dNoMesh: '此模型中没有找到网格。', model3dMissing: '有 {count} 个依赖文件未找到。', model3dProgressOpen: '正在读取文件', model3dProgressBuild: '正在创建网格', model3dDynamicBone: '[3D] 启用物理模拟', shortcutToggleDynamicBone: '[3D] 切换物理模拟', model3dFootIk: '[Unity] 人形动画使用脚部 IK', model3dOutline: '[3D] 显示轮廓线', shortcutToggleOutline: '[3D] 切换轮廓线' },
      'zh-TW': { model3dFollow: '[3D] 鏡頭跟隨', model3dFollowAuto: '自動', model3dFollowAlways: '始終跟隨', model3dFollowFixed: '固定', model3dLevelFog: '[Unreal] 顯示地圖的霧', shortcutToggleLevelFog: '[Unreal] 切換地圖的霧', model3dLevelLights: '[Unreal] 使用地圖內建的燈光', shortcutToggleLevelLights: '[Unreal] 切換地圖燈光', model3dSection: '播放段落', model3dSlot: '插槽', model3dWholeMontage: '依序播放全部', model3dShader: '[3D] 著色器', model3dShaderOriginal: '原始', model3dShaderCel: '賽璐璐', model3dShaderSoft: '柔和', model3dShaderReal: '寫實', model3dShotCamera: '[Unity] 使用 Timeline 演出鏡頭', shortcutToggleShotCamera: '[Unity] 切換演出鏡頭', model3dNeedsMappings: '這些套件使用 unversioned properties 儲存。請將遊戲的 .usmap 檔案放在拖入的資料夾中。', model3dNoClip: '此檔案中沒有動畫片段。', model3dNoMesh: '此模型中找不到網格。', model3dMissing: '有 {count} 個相依檔案找不到。', model3dProgressOpen: '正在讀取檔案', model3dProgressBuild: '正在建立網格', model3dDynamicBone: '[3D] 啟用物理模擬', shortcutToggleDynamicBone: '[3D] 切換物理模擬', model3dFootIk: '[Unity] 人形動畫使用腳部 IK', model3dOutline: '[3D] 顯示輪廓線', shortcutToggleOutline: '[3D] 切換輪廓線' },
    });
    spive.config.define('model3d.dynamicBone', {
      default: true,
      type: 'boolean',
      storageKey: 'unspiv_model3d_dynamic_bone',
    });
    spive.config.define('model3d.footIk', {
      default: false,
      type: 'boolean',
      storageKey: 'unspiv_model3d_foot_ik',
    });
    spive.config.define('model3d.shotCamera', {
      default: false,
      type: 'boolean',
      storageKey: 'unspiv_model3d_shot_camera',
    });
    spive.config.define('model3d.cameraFollow', {
      default: 'auto',
      storageKey: 'unspiv_model3d_camera_follow',
    });
    spive.config.define('model3d.levelLights', {
      default: true,
      type: 'boolean',
      storageKey: 'unspiv_model3d_level_lights',
    });
    spive.config.define('model3d.levelFog', {
      default: true,
      type: 'boolean',
      storageKey: 'unspiv_model3d_level_fog',
    });
    spive.config.define('model3d.outline', {
      default: true,
      type: 'boolean',
      storageKey: 'unspiv_model3d_outline',
    });
    spive.config.define('model3d.shader', {
      default: 'original',
      storageKey: 'unspiv_model3d_shader',
    });
    state.shaderStyle = asShaderStyle(spive.config.get('model3d.shader'));
    state.dynamicBonesEnabled = spive.config.get('model3d.dynamicBone') !== false;
    state.footIk = spive.config.get('model3d.footIk') === true;
    state.shotCameraEnabled = spive.config.get('model3d.shotCamera') === true;
    state.cameraFollow = asFollowMode(spive.config.get('model3d.cameraFollow'));
    state.levelLightsEnabled = spive.config.get('model3d.levelLights') !== false;
    state.levelFogEnabled = spive.config.get('model3d.levelFog') !== false;
    state.showOutlines = spive.config.get('model3d.outline') !== false;
    context.subscriptions.add(
      spive.config.onDidChange((key: string) => {
        if (key === 'model3d.dynamicBone') state.dynamicBonesEnabled = spive.config.get('model3d.dynamicBone') !== false;
        if (key === 'model3d.footIk') state.footIk = spive.config.get('model3d.footIk') === true;
        if (key === 'model3d.shotCamera') state.shotCameraEnabled = spive.config.get('model3d.shotCamera') === true;
        if (key === 'model3d.cameraFollow') state.cameraFollow = asFollowMode(spive.config.get('model3d.cameraFollow'));
        if (key === 'model3d.shader') Model3dRenderer.setShaderStyle(asShaderStyle(spive.config.get('model3d.shader')));
        if (key === 'model3d.levelLights') Model3dRenderer.setLevelLights(spive.config.get('model3d.levelLights') !== false);
        if (key === 'model3d.levelFog') Model3dRenderer.setLevelFog(spive.config.get('model3d.levelFog') !== false);
        if (key === 'model3d.outline') {
          const enabled = spive.config.get('model3d.outline') !== false;
          state.showOutlines = enabled;
          Model3dRenderer.live.forEach((renderer) => renderer.setOutlines(enabled));
        }
      }),
    );
    context.subscriptions.add(spive.commands.registerCommand({ id: 'model3d.toggleDynamicBone', titleKey: 'shortcutToggleDynamicBone', configurable: true, order: 73, handler: () => toggleConfigWithNotice(spive, 'model3d.dynamicBone', 'shortcutToggleDynamicBone') }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'model3d.toggleDynamicBone', key: '' }));
    context.subscriptions.add(spive.commands.registerCommand({ id: 'model3d.toggleOutline', titleKey: 'shortcutToggleOutline', configurable: true, order: 74, handler: () => toggleConfigWithNotice(spive, 'model3d.outline', 'shortcutToggleOutline') }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'model3d.toggleOutline', key: '' }));
    context.subscriptions.add(spive.commands.registerCommand({ id: 'model3d.toggleShotCamera', titleKey: 'shortcutToggleShotCamera', configurable: true, order: 75, handler: () => toggleConfigWithNotice(spive, 'model3d.shotCamera', 'shortcutToggleShotCamera') }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'model3d.toggleShotCamera', key: '' }));
    context.subscriptions.add(spive.commands.registerCommand({ id: 'model3d.toggleLevelLights', titleKey: 'shortcutToggleLevelLights', configurable: true, order: 76, handler: () => toggleConfigWithNotice(spive, 'model3d.levelLights', 'shortcutToggleLevelLights') }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'model3d.toggleLevelLights', key: '' }));
    context.subscriptions.add(spive.commands.registerCommand({ id: 'model3d.toggleLevelFog', titleKey: 'shortcutToggleLevelFog', configurable: true, order: 77, handler: () => toggleConfigWithNotice(spive, 'model3d.levelFog', 'shortcutToggleLevelFog') }));
    context.subscriptions.add(spive.keybindings.registerDefault({ command: 'model3d.toggleLevelFog', key: '' }));
    context.subscriptions.add(
      spive.settings.registerGeneralSection({
        id: 'model3d.settings',
        tab: 'model',
        order: 56,
        checkboxes: [
          { key: 'model3d.dynamicBone', labelKey: 'model3dDynamicBone' },
          { key: 'model3d.footIk', labelKey: 'model3dFootIk' },
          { key: 'model3d.shotCamera', labelKey: 'model3dShotCamera' },
          { key: 'model3d.levelLights', labelKey: 'model3dLevelLights' },
          { key: 'model3d.levelFog', labelKey: 'model3dLevelFog' },
          { key: 'model3d.outline', labelKey: 'model3dOutline' },
        ],
        separator: false,
      }),
    );
    context.subscriptions.add(
      spive.settings.registerGeneralSection({
        id: 'model3d.shader',
        tab: 'model',
        order: 16,
        component: ShaderSelector,
        separator: false,
      }),
    );
    context.subscriptions.add(
      spive.settings.registerGeneralSection({
        id: 'model3d.cameraFollow',
        tab: 'model',
        order: 17,
        component: CameraFollowSelector,
        separator: false,
      }),
    );
    context.subscriptions.add(
      spive.renderers.registerProvider({
        id: 'model3d',
        order: 5,
        canHandle: (scene) => scene.kind === 'model3d',
        create: (isExport: boolean) => {
          const renderer = new Model3dRenderer(isExport);
          Model3dRenderer.live.add(renderer);
          return renderer;
        },
        preload: false,
        exportToRoot: true,
        hasBundles: (scene) => !scene.binaryFile,
        async exportModel(_dir: string, _scene: unknown, renderer: Model3dRenderer, targetDir: string) {
          return !!(await renderer.exportGlb(targetDir));
        },
        async exportBundles(_dir: string, _scene: unknown, renderer: Model3dRenderer, targetDir: string, report?: (percent: number) => void) {
          return (await renderer.copySourceFiles(targetDir, report)) > 0;
        },
      }),
    );
  },
};
