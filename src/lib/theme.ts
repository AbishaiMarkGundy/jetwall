export type ThemeId = "dark-cb" | "dark" | "light-cb" | "light" | "grid";
export type ThemeChoice = ThemeId | "system";

export interface ThemeMeta {
  id: ThemeId;
  label: string;
  hint: string;
  scheme: "dark" | "light";
  /** canvas, panel, primary, success, attention, danger: for the picker swatch. */
  swatch: [string, string, string, string, string, string];
}

export const THEMES: ThemeMeta[] = [
  { id: "dark-cb", label: "Dark · Protanopia & Deuteranopia", hint: "Default. Blue for success, orange for danger.", scheme: "dark", swatch: ["#0d1117", "#161b22", "#bfc6fc", "#5189ca", "#e5c647", "#d56939"] },
  { id: "dark", label: "Dark", hint: "Material 3 dark with green / red status.", scheme: "dark", swatch: ["#111318", "#1b1d23", "#a8c7fa", "#3fb950", "#d29922", "#f85149"] },
  { id: "light-cb", label: "Light · Protanopia & Deuteranopia", hint: "Blue for success, brick for danger.", scheme: "light", swatch: ["#f6f8fa", "#ffffff", "#4723a9", "#256aa4", "#8f7000", "#a12f2f"] },
  { id: "light", label: "Light", hint: "Material 3 baseline light.", scheme: "light", swatch: ["#f9f9ff", "#ffffff", "#6750a4", "#1a7f37", "#9a6700", "#cf222e"] },
  { id: "grid", label: "Grid", hint: "The original neon look.", scheme: "dark", swatch: ["#080c14", "#0f172a", "#00f0ff", "#10b981", "#ff9e00", "#f43f5e"] },
];

export const DEFAULT_THEME: ThemeId = "dark-cb";
export const THEME_KEY = "jetwall:theme";
const IDS = THEMES.map((t) => t.id) as string[];

export function isThemeChoice(v: unknown): v is ThemeChoice {
  return v === "system" || (typeof v === "string" && IDS.includes(v));
}

/** "system" follows the OS light/dark setting, using the colorblind-safe pair. */
export function resolveTheme(choice: ThemeChoice, prefersLight: boolean): ThemeId {
  return choice === "system" ? (prefersLight ? "light-cb" : "dark-cb") : choice;
}

/** Runs before first paint. `?theme=<id>` in any URL also sets (and saves) the theme. */
/** Runs before first paint (inlined in <head>) so there's no flash of the wrong theme. */
export const THEME_BOOT_SCRIPT = `(function(){try{var q=new URLSearchParams(location.search).get("theme");if(q&&(q==="system"||${JSON.stringify(IDS)}.indexOf(q)>=0))localStorage.setItem(${JSON.stringify(THEME_KEY)},q);var c=localStorage.getItem(${JSON.stringify(THEME_KEY)})||${JSON.stringify(DEFAULT_THEME)};var ids=${JSON.stringify(IDS)};if(c==="system"){c=matchMedia("(prefers-color-scheme: light)").matches?"light-cb":"dark-cb"}if(ids.indexOf(c)<0)c=${JSON.stringify(DEFAULT_THEME)};document.documentElement.dataset.theme=c}catch(e){document.documentElement.dataset.theme=${JSON.stringify(DEFAULT_THEME)}}})();`;
