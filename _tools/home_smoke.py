# -*- coding: utf-8 -*-
"""Headless-смок главной сцены Home (этап «Домашний экран»).
Проверяет: режимы rainbow/dark, ник игрока, измеренный RTT, featured-карты с API,
отсутствие ошибок консоли. Артефакты — скриншоты в _tools/home_smoke_artifacts/."""
import io
import os
import re
import sys
import time

from playwright.sync_api import sync_playwright

BASE = 'http://127.0.0.1:5173/'
ART = os.path.join('_tools', 'home_smoke_artifacts')
os.makedirs(ART, exist_ok=True)

results = []
console_errors = []
page_errors = []
failed_requests = []


def check(name, ok, detail=''):
    results.append((name, bool(ok), detail))
    print(('PASS' if ok else 'FAIL') + ' | ' + name + (' | ' + detail if detail else ''))


with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={'width': 1920, 'height': 1000})
    # Ник задаём до скриптов страницы: Home читает localStorage при монтировании
    context.add_init_script("localStorage.setItem('uu:nickname', 'Даниил');")
    page = context.new_page()
    page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
    page.on('pageerror', lambda e: page_errors.append(str(e)))
    page.on('requestfailed', lambda r: failed_requests.append(r.url))

    page.goto(BASE, wait_until='networkidle', timeout=30000)
    time.sleep(1.5)  # даём RTT-замеру и featured-запросу отработать

    # ── Rainbow (режим по умолчанию) ─────────────────────────────────────────
    check('rainbow: чип «Радужная» виден', page.get_by_text('✦ Радужная').is_visible())
    check('rainbow: чип «Мрачная» виден', page.locator('[data-testid=home-theme-dark]').is_visible())
    check('rainbow: тема в localStorage',
          page.evaluate("localStorage.getItem('uu_theme_mode')") in (None, 'rainbow'),
          page.evaluate("localStorage.getItem('uu_theme_mode')"))
    check('nick: «Даниил · в сети» на сцене',
          page.get_by_text('Даниил · в сети').count() >= 1)

    rtt_text = page.locator('[data-testid=home-footer-status]').inner_text()
    check('rtt: измеренное значение (формат «● Подключено · N мс»)',
          re.fullmatch(r'● Подключено · \d+ мс', rtt_text.strip()) is not None, rtt_text.strip())

    featured = page.locator('[data-testid=home-featured-card]')
    check('featured: 2 карты из API', featured.count() == 2, 'count=%d' % featured.count())
    srcs = [featured.nth(i).get_attribute('src') or '' for i in range(featured.count())]
    ok_src = all(s and ('/uploads/' in s or '/assets/' in s or '/src/assets/' in s) for s in srcs)
    check('featured: у обеих карт валидный src (сервер или Figma-заглушка)', ok_src, ' | '.join(srcs))

    page.screenshot(path=os.path.join(ART, 'home_rainbow.png'), full_page=True)

    # ── Dark по клику на чип «Мрачная» ───────────────────────────────────────
    page.locator('[data-testid=home-theme-dark]').click()
    time.sleep(0.5)
    check('dark: тема в localStorage',
          page.evaluate("localStorage.getItem('uu_theme_mode')") == 'dark',
          page.evaluate("localStorage.getItem('uu_theme_mode')"))
    # Сукно: золотая кромка #b99c62 (rgb 185,156,98) присутствует на сцене
    gold = page.evaluate(
        "() => Array.from(document.querySelectorAll('div')).filter("
        "d => getComputedStyle(d).borderTopColor === 'rgb(185, 156, 98)').length")
    check('dark: золотая кромка сукна #b99c62', gold >= 1, 'элементов=%d' % gold)
    # Активный тёмный чип: цвет текста atlasCream #f5e5c4 (rgb 245,229,196)
    chip_color = page.evaluate(
        "() => { const el = document.querySelector('[data-testid=home-theme-dark]');"
        " if (!el) return ''; const t = el.querySelector('p') || el;"
        " return getComputedStyle(t).color; }")
    check('dark: активный чип «Мрачная» кремовый', chip_color == 'rgb(245, 229, 196)', chip_color)
    check('dark: чип «Радужная» остался видимым', page.get_by_text('✦ Радужная').is_visible())
    page.screenshot(path=os.path.join(ART, 'home_dark.png'), full_page=True)

    # ── Обратно в rainbow ────────────────────────────────────────────────────
    page.locator('[data-testid=home-theme-rainbow]').click()
    time.sleep(0.5)
    check('back-to-rainbow: тема в localStorage',
          page.evaluate("localStorage.getItem('uu_theme_mode')") == 'rainbow',
          page.evaluate("localStorage.getItem('uu_theme_mode')"))
    warm = page.evaluate(
        "() => Array.from(document.querySelectorAll('div')).filter("
        "d => getComputedStyle(d).borderTopColor === 'rgb(255, 246, 231)').length")
    check('back-to-rainbow: светлая кромка сукна вернулась', warm >= 1, 'элементов=%d' % warm)

    browser.close()

check('console: нет ошибок', len(console_errors) == 0, '; '.join(console_errors[:3]))
check('pageerror: нет исключений', len(page_errors) == 0, '; '.join(page_errors[:3]))
check('requests: нет сорванных', len(failed_requests) == 0, '; '.join(failed_requests[:3]))

fails = [r for r in results if not r[1]]
print('SUMMARY: %d/%d passed' % (len(results) - len(fails), len(results)))
sys.exit(1 if fails else 0)
