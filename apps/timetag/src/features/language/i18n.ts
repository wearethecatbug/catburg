import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { resources } from './translations';

void i18n.use(initReactI18next).init({
  resources,
  lng: 'en',
  fallbackLng: 'en',
  supportedLngs: ['en', 'ru'],
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

export default i18n;

export function currentLanguage() {
  return i18n.resolvedLanguage === 'ru' ? 'ru' : 'en';
}
