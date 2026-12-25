'use strict';

// Apply the stored palette before loading the page styles, including after a hard reload.
(() => {
  const key = 'neardrop-theme';
  const preference = window.matchMedia('(prefers-color-scheme: dark)');
  let choice;
  try { choice = localStorage.getItem(key); } catch { /* Follow the system by default. */ }

  function apply() {
    const dark = choice === 'dark' || (choice !== 'light' && preference.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.querySelector('meta[name="theme-color"]').content = dark ? '#111523' : '#f5f7fc';
    const button = document.getElementById('theme-button');
    if (button) {
      button.title = dark ? '切换至浅色模式' : '切换至深色模式';
      button.setAttribute('aria-label', button.title);
      button.querySelector('use').setAttribute('href', dark ? '/icons.svg#sun' : '/icons.svg#moon');
    }
  }

  apply();
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme-button').addEventListener('click', () => {
      choice = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      apply();
      try { localStorage.setItem(key, choice); } catch { /* This tab can still switch. */ }
    });
  });
  preference.addEventListener?.('change', apply);
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) {
      choice = event.newValue;
      apply();
    }
  });
})();
