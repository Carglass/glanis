import { type I18n, makeI18n } from "./messages";

const i18n = makeI18n();

export const useI18n = (): I18n => i18n;
