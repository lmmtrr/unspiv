import en from '../locales/en.json';
import ja from '../locales/ja.json';
import zh from '../locales/zh.json';
import zhTW from '../locales/zh-TW.json';
import ko from '../locales/ko.json';
import { storage } from '../../platform/storage/storage.js';

const translations = $state({ en: { ...en }, ja: { ...ja }, zh: { ...zh }, 'zh-TW': { ...zhTW }, ko: { ...ko } });

function detectLocale() {
  const languages = typeof navigator === 'undefined' ? [] : (navigator.languages?.length ? navigator.languages : [navigator.language]);
  for (const language of languages) {
    const tag = String(language || '').toLowerCase();
    if (tag.startsWith('zh')) return /^zh-(tw|hk|mo|hant)/.test(tag) ? 'zh-TW' : 'zh';
    const base = tag.split('-')[0];
    if (base === 'en' || base === 'ja' || base === 'ko') return base;
  }
  return 'en';
}

const savedLocale = storage.getItem('unspiv_language');
let locale = $state(savedLocale && savedLocale in translations ? savedLocale : detectLocale());

export function t(key, params) {
  const text = translations[locale]?.[key] || translations.en?.[key] || key;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m));
}

export function describeError(error) {
  const code = typeof error === 'object' ? error?.code : undefined;
  if (code) {
    const key = `error_${code}`;
    const text = t(key, error.params);
    if (text !== key) return text;
  }
  return typeof error === 'string' ? error : (error?.message || String(error));
}

export function getLocale() {
  return locale;
}

export function setLocale(lang) {
  locale = lang;
  storage.setItem('unspiv_language', lang);
}

export function registerMessages(messagesByLocale) {
  for (const [lang, messages] of Object.entries(messagesByLocale || {})) {
    translations[lang] = { ...(translations[lang] || {}), ...messages };
  }
}
