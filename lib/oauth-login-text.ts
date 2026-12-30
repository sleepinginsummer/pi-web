import type { Translate } from "./i18n/types";

/** Radius asks for the browser's final address. Preserve custom providers' own instructions. */
export function localizeOAuthText(text: string, t: Translate): string {
  return text === "Continue in your browser. If the browser is on another machine, paste the final address from its address bar here:"
    ? t("models.oauthText.pasteFinalAddress")
    : text;
}
