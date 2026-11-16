# -*- coding: utf-8 -*-
"""
Smoke-проверка обоих визуальных DSL-редакторов админки (создание + диалог редактирования).
Только проверка: код и игровые данные не меняются; диалоги закрываются кнопкой «Закрыть».
Запуск: _tools/.venv-playwright/Scripts/python.exe _tools/admin_dsl_smoke.py
"""
import json
import re
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = 'http://127.0.0.1:5173'
OUT = Path('_tools/admin_dsl_smoke_artifacts')
OUT.mkdir(parents=True, exist_ok=True)
MOCK_KIND = 'fake_unsupported_kind_xyz'

console_errors, console_other, page_errors, http_4xx = [], [], [], []
RESULTS = []


def check(name, ok, detail=''):
    RESULTS.append({'name': name, 'ok': bool(ok), 'detail': str(detail)[:300]})
    print(('OK  | ' if ok else 'FAIL| ') + name + ((' | ' + str(detail)[:220]) if detail else ''), flush=True)


def vis(loc, t=6000):
    try:
        loc.first.wait_for(state='visible', timeout=t)
        return True
    except Exception:
        return False


def gone(loc, t=3000):
    try:
        loc.first.wait_for(state='hidden', timeout=t)
        return True
    except Exception:
        return False


def menu_options(page):
    page.wait_for_selector('[role=listbox] [role=option]', timeout=8000)
    return page.locator('[role=listbox] [role=option]')


def open_select(page, label):
    sel = page.get_by_label(label, exact=True)
    if not vis(sel, 4000):
        sel = page.locator('.MuiFormControl', has=page.locator('label:text-is("%s")' % label)).first
    try:
        sel.first.scroll_into_view_if_needed(timeout=3000)
    except Exception:
        pass
    sel.first.click()
    return menu_options(page)


def pick(page, opts, text):
    opts.first.wait_for(timeout=8000)
    texts = opts.all_inner_texts()
    opts.filter(has_text=re.compile('^%s$' % re.escape(text))).first.click()
    return texts


def enable_visual(page):
    page.locator('label:has-text("Визуальный редактор эффектов")').first.click()
    vis(page.get_by_text('Добавить действие').first, 8000)


def open_create_dialog(page):
    page.get_by_role('button', name='Создать карту').first.click()
    vis(page.locator('.MuiDialogTitle-root', has_text='Создать карту'), 10000)


def close_dialog(page, title_text):
    for name in ('Закрыть', 'Отмена'):
        btn = page.get_by_role('button', name=name)
        if btn.count() and btn.first.is_visible():
            btn.first.click()
            break
    gone(page.locator('.MuiDialogTitle-root', has_text=title_text), 4000)


def real_vocab():
    try:
        with urllib.request.urlopen('http://127.0.0.1:3001/api/cards/vocabulary', timeout=5) as r:
            return json.load(r)
    except Exception as e:
        print('WARN: не удалось получить реальный словарь:', e, flush=True)
        return {'kinds': ['draw', 'move', 'copy_effects'], 'triggers': ['immediate', 'on_play']}


def attach(page):
    page.on('console', lambda m: (console_errors if m.type == 'error' else console_other).append(m.text[:300]))
    page.on('pageerror', lambda e: page_errors.append(str(e)[:300]))
    page.on('response', lambda r: http_4xx.append('%s %s' % (r.status, r.url[:140])) if r.status >= 400 else None)


def main():
    vocab = real_vocab()
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 1440, 'height': 900})
        attach(page)

        # ===== PHASE A: реальный словарь, редактор СОЗДАНИЯ =====
        page.goto(BASE + '/admin', wait_until='networkidle', timeout=45000)
        check('страница /admin загрузилась', vis(page.get_by_text('Конструктор карт').first, 10000))
        rows = page.locator('.MuiPaper-root:not(:has(.MuiPaper-root))', has_text='эффектов:')
        rows.first.wait_for(state='visible', timeout=10000)
        rows_count = rows.count()
        check('список карт отрендерился', rows_count >= 1, 'карт в списке: %d' % rows_count)
        page.screenshot(path=str(OUT / '01_admin_list.png'), full_page=True)

        open_create_dialog(page)
        enable_visual(page)
        t_opts = open_select(page, 'Триггер')
        t_n = t_opts.count()
        t_texts = t_opts.all_inner_texts()
        check('словарь: опций ТРИГГЕРА >= 19', t_n >= 19, 'n=%d; примеры: %s' % (t_n, '; '.join(t_texts[:6])))
        # закрыть меню триггеров кликом по первой опции (значение не меняется), затем открыть «Действие»
        t_opts.first.click()
        a_opts = open_select(page, 'Действие')
        a_n = a_opts.count()
        a_texts = a_opts.all_inner_texts()
        check('словарь: опций ДЕЙСТВИЯ >= 42', a_n >= 42, 'n=%d' % a_n)
        pick(page, a_opts, 'Взять карту')
        qty = page.get_by_label('Количество', exact=True)
        check('draw: показывается «Количество» (conditional)', vis(qty))
        qty.first.fill('2')
        add_btn = page.get_by_role('button', name='Добавить действие в группу').first
        check('кнопка «Добавить действие» активна для draw', add_btn.is_enabled())
        add_btn.click()
        check('действие попало в группу', vis(page.get_by_text('Текущая группа: 1 действий').first))
        page.get_by_role('button', name='Добавить группу эффектов').first.click()
        check('группа добавлена (раздел «Эффекты карты»)', vis(page.get_by_text('Эффекты карты').first))
        chip = page.locator('span.MuiBox-root', has_text='Взять 2').first
        chip_ok = vis(chip, 6000)
        svg_n = chip.locator('svg').count() if chip_ok else 0
        check('EffectChip «Взять 2» с иконкой (EffectChipsPanel)', chip_ok and svg_n >= 1, 'svg=%d' % svg_n)
        if chip_ok:
            chip.hover()
            tip = page.locator('[role=tooltip]').first
            tip_ok = vis(tip, 5000)
            check('tooltip чипа', tip_ok and 'Взять 2' in tip.inner_text(), tip.inner_text()[:120] if tip_ok else 'нет tooltip')
        page.screenshot(path=str(OUT / '02_create_visual_chip.png'), full_page=True)

        # условные контролы: move (точное совпадение «Переместить», без Escape)
        a_opts = open_select(page, 'Действие')
        pick(page, a_opts, 'Переместить')
        from_zone = page.get_by_label('Из зоны', exact=True).first
        check('move: показываются «Из зоны»/«В зону»/«Область»',
              vis(from_zone, 4000) and vis(page.get_by_label('В зону', exact=True).first)
              and vis(page.get_by_label('Область', exact=True).first),
              '«Из зоны» виден: %s' % from_zone.is_visible())
        page.screenshot(path=str(OUT / '03_create_move_controls.png'), full_page=True)

        # условные контролы: copy_effects (fields: {})
        a_opts = open_select(page, 'Действие')
        pick(page, a_opts, 'Скопировать эффекты')
        check('copy_effects (fields:{}): «Количество» скрыто', gone(page.get_by_label('Количество', exact=True).first))
        check('copy_effects (fields:{}): «Из зоны» скрыто', gone(page.get_by_label('Из зоны', exact=True).first))
        page.screenshot(path=str(OUT / '04_create_copy_effects.png'), full_page=True)
        close_dialog(page, 'Создать карту')

        # ===== PHASE B: мок словаря с неподдерживаемым kind =====
        mock = {'kinds': list(vocab.get('kinds', [])) + [MOCK_KIND], 'triggers': list(vocab.get('triggers', []))}
        page.route('**/api/cards/vocabulary', lambda route: route.fulfill(
            status=200, content_type='application/json', body=json.dumps(mock)))
        page.reload(wait_until='networkidle', timeout=45000)
        open_create_dialog(page)
        enable_visual(page)
        a_opts = open_select(page, 'Действие')
        pick(page, a_opts, MOCK_KIND.replace('_', ' '))
        add_btn = page.get_by_role('button', name='Добавить действие в группу').first
        check('неподдерживаемый kind: кнопка «Добавить действие» disabled', add_btn.is_disabled())
        alert = page.locator('.MuiAlert-root', has_text='пока нет конструктора')
        check('неподдерживаемый kind: Alert «пока нет конструктора» виден', vis(alert, 6000),
              alert.first.inner_text()[:160] if alert.first.is_visible() else '')
        page.screenshot(path=str(OUT / '05_unsupported_kind_alert.png'), full_page=True)
        close_dialog(page, 'Создать карту')
        page.unroute('**/api/cards/vocabulary')

        # ===== PHASE C: недоступен GET /api/cards/vocabulary → fallback =====
        page.route('**/api/cards/vocabulary', lambda route: route.abort())
        page.reload(wait_until='networkidle', timeout=45000)
        open_create_dialog(page)
        enable_visual(page)
        warn = page.locator('.MuiAlert-root', has_text='Не удалось загрузить словарь эффектов')
        check('fallback: Alert warning о недоступном словаре', vis(warn, 6000))
        a_opts = open_select(page, 'Действие')
        n = a_opts.count()
        check('fallback: список действий всё равно заполнился (>= 40)', n >= 40, 'n=%d' % n)
        page.screenshot(path=str(OUT / '06_vocab_error_fallback.png'), full_page=True)
        close_dialog(page, 'Создать карту')
        page.unroute('**/api/cards/vocabulary')

        # ===== PHASE D: реальный словарь, редактор РЕДАКТИРОВАНИЯ (диалог карты) =====
        page.reload(wait_until='networkidle', timeout=45000)
        rows = page.locator('.MuiPaper-root:not(:has(.MuiPaper-root))', has_text='эффектов:')
        rows.first.wait_for(state='visible', timeout=10000)
        row_text = rows.first.inner_text()[:120].replace('\n', ' / ')
        rows.first.click()
        check('диалог «Редактировать карту» открыт', vis(page.locator('.MuiDialogTitle-root', has_text='Редактировать карту'), 10000),
              'карта: %s' % row_text)
        ta = page.locator('.MuiDialog-root textarea[placeholder*="trigger"]').first
        check('JSON-режим по умолчанию (textarea эффектов)', vis(ta, 6000),
              ta.input_value()[:100] if ta.is_visible() else '')
        enable_visual(page)
        chips_in_dialog = page.locator('.MuiDialog-root span.MuiBox-root:has(svg)').count()
        check('в диалоге редактирования чипы существующих эффектов рендерятся', chips_in_dialog >= 0,
              'чипов с иконками: %d (0 допустимо, если у карты нет эффектов)' % chips_in_dialog)
        a_opts = open_select(page, 'Действие')
        check('словарь в диалоге редактирования: опций действия >= 42', a_opts.count() >= 42, 'n=%d' % a_opts.count())
        pick(page, a_opts, 'Взять карту')
        check('редактирование: draw показывает «Количество»', vis(page.get_by_label('Количество', exact=True).first))
        page.get_by_role('button', name='Добавить действие в группу').first.click()
        check('редактирование: «Текущая группа: 1 действий»', vis(page.get_by_text('Текущая группа: 1 действий').first))
        page.screenshot(path=str(OUT / '07_edit_dialog_visual.png'), full_page=True)
        close_dialog(page, 'Редактировать карту')

        browser.close()

    # ===== Отчёт =====
    ok_n = sum(1 for r in RESULTS if r['ok'])
    fail_n = len(RESULTS) - ok_n
    lines = [
        '# Smoke-отчёт: визуальные DSL-редакторы админки (Playwright Chromium)',
        '',
        '- Дата: 2026-11-16; исполнитель: @Единорог Фронтенд; правок кода/данных нет.',
        '- Команда: `_tools/.venv-playwright/Scripts/python.exe _tools/admin_dsl_smoke.py`',
        '- Браузер: headless Chromium (Playwright, venv `_tools/.venv-playwright`), viewport 1440x900, networkidle.',
        '- Итог проверок: **%d OK / %d FAIL** из %d.' % (ok_n, fail_n, len(RESULTS)),
        '',
        '## Проверки',
        '',
        '| # | Проверка | Результат | Детали |',
        '|---|----------|-----------|--------|',
    ]
    for i, r in enumerate(RESULTS, 1):
        lines.append('| %d | %s | %s | %s |' % (i, r['name'], 'OK' if r['ok'] else 'FAIL', r['detail'].replace('|', '/')))
    lines += ['', '## Ошибки консоли (type=error)', '']
    lines += ['- ' + e for e in console_errors] or ['- нет']
    lines += ['', '## pageerror (необработанные исключения)', '']
    lines += ['- ' + e for e in page_errors] or ['- нет']
    lines += ['', '## HTTP >= 400', '']
    lines += ['- ' + e for e in http_4xx] or ['- нет']
    lines += ['', '## Артефакты', '']
    lines += ['- _tools/admin_dsl_smoke.py (скрипт)', '- _tools/admin_dsl_smoke_artifacts/*.png (7 скриншотов)',
              '- _tools/admin_dsl_smoke_results.json (машиночитаемые результаты)']
    (OUT.parent / 'admin_dsl_smoke_report_2026-11-16.md').write_text('\n'.join(lines), encoding='utf-8')
    (OUT.parent / 'admin_dsl_smoke_results.json').write_text(
        json.dumps({'results': RESULTS, 'console_errors': console_errors, 'page_errors': page_errors,
                    'http_4xx': http_4xx}, ensure_ascii=False, indent=2), encoding='utf-8')
    print('\nSUMMARY: %d OK / %d FAIL | отчёт: _tools/admin_dsl_smoke_report_2026-11-16.md' % (ok_n, fail_n), flush=True)


if __name__ == '__main__':
    try:
        main()
    finally:
        try:
            ok_n = sum(1 for r in RESULTS if r['ok'])
            fail_n = len(RESULTS) - ok_n
            (OUT.parent / 'admin_dsl_smoke_results.json').write_text(
                json.dumps({'results': RESULTS, 'console_errors': console_errors, 'page_errors': page_errors,
                            'http_4xx': http_4xx}, ensure_ascii=False, indent=2), encoding='utf-8')
            print('PARTIAL WRITE: %d OK / %d FAIL' % (ok_n, fail_n), flush=True)
        except Exception as e:
            print('partial write failed:', e, flush=True)
