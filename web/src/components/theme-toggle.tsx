import { useEffect, useState } from 'react';
import { applyChoice, storedChoice, type ThemeChoice } from '../theme/theme.ts';
import { Button } from './ui/button.tsx';

const NEXT: Record<ThemeChoice, ThemeChoice> = { system: 'light', light: 'dark', dark: 'system' };
const LABEL: Record<ThemeChoice, string> = { system: 'Theme: system', light: 'Theme: light', dark: 'Theme: dark' };

export function ThemeToggle() {
  const [choice, setChoice] = useState<ThemeChoice>(storedChoice);

  useEffect(() => {
    applyChoice(choice);
    if (choice !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyChoice('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [choice]);

  return (
    <Button variant="outline" aria-label={`${LABEL[choice]}. Click to change.`} onClick={() => setChoice(NEXT[choice])}>
      {LABEL[choice]}
    </Button>
  );
}
