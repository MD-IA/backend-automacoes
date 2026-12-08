import { useEffect, useState } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'tema';

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(choice: ThemeChoice) {
  const dark = choice === 'dark' || (choice === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
}

export function initTheme() {
  applyTheme(read());
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => read() === 'system' && applyTheme('system'));
}

export function useTheme(): [ThemeChoice, (c: ThemeChoice) => void] {
  const [choice, setChoice] = useState<ThemeChoice>(read);
  useEffect(() => applyTheme(choice), [choice]);
  return [
    choice,
    (c) => {
      try {
        localStorage.setItem(KEY, c);
      } catch {
        /* sem armazenamento: vale só nesta sessão */
      }
      setChoice(c);
    },
  ];
}
