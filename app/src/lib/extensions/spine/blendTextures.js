import { reuploadAtlasTextures } from './SpineCommon.js';

export const BLEND_TEXTURE_EXT = '.blendtex';

const BLEND_MODE_KEYS = { additive: 'Additive', multiply: 'Multiply', screen: 'Screen' };

export function parseBlendTextureSpec(spine, text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return null;
  }
  const modes = new Map();
  for (const [key, pages] of Object.entries(json || {})) {
    const mode = spine?.BlendMode?.[BLEND_MODE_KEYS[key]];
    if (mode === undefined || !pages || typeof pages !== 'object') continue;
    const byPage = new Map(Object.entries(pages).filter(([, file]) => typeof file === 'string' && file));
    if (byPage.size > 0) modes.set(mode, byPage);
  }
  return modes.size > 0 ? modes : null;
}

export function blendTextureFiles(spec) {
  const files = new Set();
  spec?.forEach((byPage) => byPage.forEach((file) => files.add(file)));
  return Array.from(files);
}

function forEachSkinAttachment(skin, fn) {
  if (typeof skin?.getAttachments === 'function') {
    for (const entry of skin.getAttachments()) fn(entry?.slotIndex, entry?.attachment);
    return;
  }
  const attachments = skin?.attachments;
  if (!attachments) return;
  for (const slotIndex in attachments) {
    const slotAttachments = attachments[slotIndex];
    if (!slotAttachments) continue;
    for (const name in slotAttachments) fn(Number(slotIndex), slotAttachments[name]);
  }
}

function createRegionSwapper() {
  const pageClones = new Map();
  const regionClones = new Map();
  const clonePage = (page, texture) => {
    if (!pageClones.has(page)) pageClones.set(page, new Map());
    const byTexture = pageClones.get(page);
    if (!byTexture.has(texture)) {
      const clone = Object.create(page);
      clone.texture = texture;
      byTexture.set(texture, clone);
    }
    return byTexture.get(texture);
  };
  return (region, texture) => {
    if (!regionClones.has(region)) regionClones.set(region, new Map());
    const byTexture = regionClones.get(region);
    if (!byTexture.has(texture)) {
      const clone = Object.create(region);
      clone.texture = texture;
      clone.page = clonePage(region.page, texture);
      if ('renderObject' in region) clone.renderObject = clone;
      byTexture.set(texture, clone);
    }
    return byTexture.get(texture);
  };
}

export function loadBlendTexture(assetManager, path) {
  return new Promise((resolve) => {
    try {
      assetManager.loadTexture(path, () => resolve(assetManager.get(path) ?? null), () => resolve(null));
    } catch (e) {
      resolve(null);
    }
  });
}

export async function applyBlendTextures({ gl, skeletonData, spec, textures, alphaMode, filter }) {
  if (!spec || textures.size === 0) return null;
  for (const texture of textures.values()) texture.setFilters?.(filter, filter);
  await reuploadAtlasTextures(gl, [{ pages: Array.from(textures.values(), (texture) => ({ texture, name: '' })) }], alphaMode);
  const swap = createRegionSwapper();
  const pages = new Map();
  const replace = (byPage, region) => {
    const page = region?.page;
    const texture = page?.name ? textures.get(byPage.get(page.name)) : null;
    if (!texture || page.texture === texture) return region;
    if (!pages.has(texture)) pages.set(texture, page);
    return swap(region, texture);
  };
  for (const skin of skeletonData?.skins || []) {
    forEachSkinAttachment(skin, (slotIndex, attachment) => {
      const byPage = spec.get(skeletonData.slots?.[slotIndex]?.blendMode);
      if (!byPage || !attachment) return;
      if (attachment.region) attachment.region = replace(byPage, attachment.region);
      const regions = attachment.sequence?.regions;
      if (!Array.isArray(regions)) return;
      for (let i = 0; i < regions.length; i++) regions[i] = replace(byPage, regions[i]);
    });
  }
  return pages.size > 0 ? { pages } : null;
}
