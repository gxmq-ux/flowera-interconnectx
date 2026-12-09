import { useCallback, useEffect, useState } from 'react';

export function useTheme() {
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme === 'dark');

  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (dark) {
      document.documentElement.dataset.theme = 'dark';
      meta?.setAttribute('content', '#0F1012');
    } else {
      delete document.documentElement.dataset.theme;
      meta?.setAttribute('content', '#F4F3EF');
    }
  }, [dark]);

  const toggle = useCallback(() => {
    setDark((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('fx:theme', next ? 'dark' : 'light');
      } catch {
        // ignore storage restrictions
      }
      return next;
    });
  }, []);

  return { dark, toggle };
}
