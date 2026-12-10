const DOCUMENT_EXTENSION = /\.(?:pdf|doc|docx|odt|rtf|ppt|pptx|odp|xls|xlsx|ods|csv|zip|7z|rar)(?:$|[/?#&])/i;

export function isValidRulesUrl(value) {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    return !DOCUMENT_EXTENSION.test(decodeURIComponent(url.href));
  } catch {
    return false;
  }
}
