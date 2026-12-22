'use client';

import { useTranslation } from 'react-i18next';
import { useLanguagePreference } from './LanguageProvider';
import type { TimeTagLanguage } from './translations';
import { ThemedSelect } from '@/shared/ui';

export function LanguagePicker({ variant }: { variant: 'header' | 'settings' }) {
  const { language, selectLanguage, storageError } = useLanguagePreference();
  const { t } = useTranslation();
  const isHeader = variant === 'header';
  const control = (
    <ThemedSelect
      className={isHeader ? 'timetag-language-picker-select' : ''}
      selectedLabel={isHeader ? language.toUpperCase() : undefined}
      showSelectedCheck={isHeader}
      useSvgChevron={isHeader}
      value={language}
      onValueChange={(value) => selectLanguage(value as TimeTagLanguage)}
      ariaLabel={t('language.interface')}
      options={[
        { value: 'en', label: t('language.english') },
        { value: 'ru', label: t('language.russian') },
      ]}
    />
  );
  if (variant === 'header') return <span className="timetag-language-picker"><span className="sr-only">{t('language.label')}</span>{control}{storageError && <span role="status" className="sr-only">{t('language.saveFailed')}</span>}</span>;
  return <div className="timetag-settings-row timetag-language-picker"><span><strong>{t('language.interface')}</strong><small>{t('language.description')}</small></span>{control}{storageError && <p role="status">{t('language.saveFailed')}</p>}</div>;
}
