import zhDict from '../../locale/zh.json'
import enDict from '../../locale/en.json'

export const CLEANER_LOCALE_NS = 'conversation-cleaner'

export const CLEANER_LOCALE_DICTS: Record<'zh' | 'en', Record<string, string>> = {
  zh: zhDict,
  en: enDict,
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

/** Format `{placeholder}` templates safely when falling back outside bound locale. */
export function formatTemplate(
  template: string,
  params?: Record<string, string | number>,
): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/gu, (full, key: string) => {
    const value = params[key]
    return value === undefined ? full : String(value)
  })
}

export function createFallbackTranslator(activeLocale: string): TranslateFn {
  const dict = activeLocale.toLowerCase().startsWith('zh') ? zhDict : enDict
  return (key, params) => {
    const raw = (dict as Record<string, string>)[key]
      ?? (enDict as Record<string, string>)[key]
      ?? key
    return formatTemplate(raw, params)
  }
}
