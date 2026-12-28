// Historical notifications are immutable. Normalize old presentation labels only.
export function notificationCopy(value: string): string {
  const text = value.replace(/DEMO-кошти/g, "кошти в обліку")
    .replace(/DEMO-повернення коштів/g, "Повернення суми")
    .replace(/DEMO-обліку/g, "внутрішньому обліку")
    .replace(/в демонстраційному режимі/g, "у внутрішньому обліку")
    .replace(/ — демонстраційний/g, "")
    .replace(/демонстрацію/giu, "перевірку")
    .replace(/(?:демонстраційн(?:ий|ого|ому|им|а|ої|у|ою|е|і|их)|тестов(?:ий|ого|ому|им|а|ої|у|ою|е|і|их)|навчальн(?:ий|ого|ому|им|а|ої|у|ою|е|і|их))\s+/giu, "");
  return text.charAt(0).toLocaleUpperCase("uk-UA") + text.slice(1);
}
