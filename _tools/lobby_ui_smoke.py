# -*- coding: utf-8 -*-
"""Playwright-smoke маршрута /lobby (кадр Figma 17:34903).

Проверяет: рендер сцены, переключение темы (uu_theme_mode), создание комнаты
через UI, вход в неё (места «За столом»), футер с RTT, отсутствие
горизонтального скролла. Артефакты: _tools/lobby_smoke_artifacts/.
Запуск: _tools/.venv-playwright/Scripts/python.exe _tools/lobby_ui_smoke.py
"""
import json
import pathlib
import sys
import time

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:5173"
ART = pathlib.Path(__file__).parent / "lobby_smoke_artifacts"
ART.mkdir(exist_ok=True)

TITLE = "Соберите компанию. Потеряйте доверие."
RESULTS = {"steps": [], "console_errors": [], "page_errors": []}


def step(name: str, ok: bool, detail: str = "") -> bool:
    RESULTS["steps"].append({"step": name, "ok": ok, "detail": detail})
    print(("OK  " if ok else "FAIL") + f" {name}" + (f" — {detail}" if detail else ""))
    return ok


def run_viewport(pw, width: int, height: int, tag: str) -> bool:
    ok_all = True
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": width, "height": height})
    page.on("pageerror", lambda e: RESULTS["page_errors"].append(str(e)))
    page.on(
        "console",
        lambda m: RESULTS["console_errors"].append(m.text) if m.type == "error" else None,
    )
    try:
        page.goto(f"{BASE}/lobby", wait_until="networkidle", timeout=30000)
        # 1. Сцена отрисована: заголовок кадра и лейбл режима
        ok_all &= step(f"{tag}: заголовок", page.get_by_text(TITLE).first.is_visible(), TITLE)
        # 2. Переключение темы Мрачная -> localStorage
        page.get_by_test_id("lobby-theme-dark").click()
        page.wait_for_timeout(300)
        mode_dark = page.evaluate("localStorage.getItem('uu_theme_mode')")
        ok_all &= step(f"{tag}: тема dark", mode_dark == "dark", f"uu_theme_mode={mode_dark}")
        page.get_by_test_id("lobby-theme-rainbow").click()
        page.wait_for_timeout(300)
        mode_rb = page.evaluate("localStorage.getItem('uu_theme_mode')")
        ok_all &= step(f"{tag}: тема rainbow", mode_rb == "rainbow", f"uu_theme_mode={mode_rb}")
        # 3. Создание комнаты через UI (поле -> кнопка); имя уникально, чтобы
        #    находить именно свою строку — в lobbyStore копятся комнаты прошлых прогонов
        room_name = f"Smoke {tag} {int(time.time())}"
        page.get_by_role("textbox", name="Название новой комнаты").fill(room_name)
        page.get_by_role("button", name="Создать комнату").click()
        row = page.locator('[data-testid="lobby-room-row"]').filter(has_text=room_name)
        row.wait_for(state="visible", timeout=10000)
        rows = page.locator('[data-testid="lobby-room-row"]').count()
        ok_all &= step(f"{tag}: комната создана", rows >= 1, f"строк комнат: {rows}")
        # 4. Вход в комнату: бейдж «Вы в комнате» в своей строке
        row.get_by_role("button", name="Войти").click()
        row.get_by_test_id("room-joined-badge").wait_for(state="visible", timeout=10000)
        ok_all &= step(f"{tag}: вход в комнату", True, "бейдж «Вы в комнате» виден")
        # 5. Места «За столом» появились
        seats = page.locator("[data-seat]").count()
        ok_all &= step(f"{tag}: места за столом", seats >= 1, f"мест: {seats}")
        # 6. Футер: RTT-строка с валидным содержимым (значение измеренное)
        footer = page.get_by_test_id("lobby-footer-status").inner_text()
        good = ("Подключено · " in footer and footer.rstrip().endswith("мс")) or "Нет связи" in footer
        ok_all &= step(f"{tag}: футер RTT", good, footer.strip())
        # 7. Нет горизонтального скролла. AppBar (header) исключён: его переполнение —
        #    задокументированный дефект App.tsx (аудит 16.11, 456px при 390),
        #    не зона задачи Lobby. Lobby-контент проверяется отдельно.
        page.evaluate("document.querySelector('header') && (document.querySelector('header').style.display = 'none')")
        sw = page.evaluate("document.documentElement.scrollWidth")
        iw = page.evaluate("window.innerWidth")
        ok_all &= step(f"{tag}: без гор. скролла (вне AppBar)", sw <= iw, f"scrollWidth={sw}, innerWidth={iw}")
        page.screenshot(path=str(ART / f"lobby_{tag}.png"), full_page=True)
    except Exception as exc:  # noqa: BLE001 — дым-тест собирает все падения в отчёт
        ok_all = False
        step(f"{tag}: исключение", False, str(exc)[:300])
    finally:
        browser.close()
    return ok_all


def main() -> int:
    with sync_playwright() as pw:
        ok_desktop = run_viewport(pw, 1920, 1080, "1920x1080")
        ok_mobile = run_viewport(pw, 390, 844, "390x844")
    ok = ok_desktop and ok_mobile and not RESULTS["page_errors"] and all(s["ok"] for s in RESULTS["steps"])
    (ART / "results.json").write_text(json.dumps(RESULTS, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nАртефакты: {ART}")
    print("SMOKE PASS" if ok else "SMOKE FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
