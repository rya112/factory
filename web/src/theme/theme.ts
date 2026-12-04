// Theme preference: follows the operating system unless the operator picks one (spec RF8).
// The same storage key is read by the bootstrap script in index.html.

export type Theme = 'light' | 'dark';
export type ThemeChoice = Theme | 'system';

const KEY = 'factory.theme';

export function systemTheme(): Theme {
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function storedChoice(): ThemeChoice {
  const v = localStorage.getItem(KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function applyChoice(choice: ThemeChoice): Theme {
  if (choice === 'system') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, choice);
  const theme = choice === 'system' ? systemTheme() : choice;
  document.documentElement.dataset.theme = theme;
  return theme;
}
