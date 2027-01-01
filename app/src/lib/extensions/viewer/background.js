import { spive } from '../../workbench/api.js';

export function applySavedBackground() {
  const imagePath = spive.config.get('viewer.backgroundImagePath');
  const color = spive.config.get('viewer.backgroundColor');
  if (imagePath) {
    document.body.style.backgroundColor = '';
    document.body.style.backgroundImage = `url("${spive.files.getAssetUrl(imagePath)}")`;
    document.body.style.backgroundSize = 'cover';
    document.body.style.backgroundPosition = 'center';
  } else if (color) {
    document.body.style.backgroundColor = color;
    document.body.style.backgroundImage = 'none';
  }
}

export function setBackgroundImage(path) {
  document.body.style.backgroundColor = '';
  document.body.style.backgroundImage = `url("${spive.files.getAssetUrl(path)}")`;
  document.body.style.backgroundSize = 'cover';
  document.body.style.backgroundPosition = 'center';
  spive.config.set('viewer.backgroundImagePath', path);
  spive.config.set('viewer.backgroundColor', '');
}

export function setBackgroundColor(color) {
  document.body.style.backgroundColor = color;
  document.body.style.backgroundImage = 'none';
  spive.config.set('viewer.backgroundColor', color);
  spive.config.set('viewer.backgroundImagePath', '');
}

export function removeBackground() {
  document.body.style.backgroundColor = '';
  document.body.style.backgroundImage = `
    linear-gradient(45deg, #333 25%, transparent 0),
    linear-gradient(45deg, transparent 75%, #333 0),
    linear-gradient(45deg, #333 25%, transparent 0),
    linear-gradient(45deg, transparent 75%, #333 0)`;
  document.body.style.backgroundSize = '32px 32px';
  document.body.style.backgroundPosition = '0 0, 16px 16px, 16px 16px, 32px 32px';
  spive.config.set('viewer.backgroundImagePath', '');
  spive.config.set('viewer.backgroundColor', '');
}
