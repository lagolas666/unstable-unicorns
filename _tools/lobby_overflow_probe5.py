# -*- coding: utf-8 -*-
"""Диагностика v5: имитируем min-width:0 на flex-обёртке и ищем реальные
виновники внутри контента Lobby при vw 390."""
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:5173"

JS = """
() => {
  // Только скрываем AppBar (дефект App.tsx), ничего не форсируем
  const header = document.querySelector('header');
  if (header) header.style.display = 'none';
  const rows = [];
  for (const e of document.querySelectorAll('body *')) {
    if (e.closest('header')) continue;
    const r = e.getBoundingClientRect();
    if (r.right <= 391 && e.scrollWidth <= 391) continue;
    let childWide = false;
    for (const c of e.children) {
      const cr = c.getBoundingClientRect();
      if (cr.right > 391 || c.scrollWidth > 391) { childWide = true; break; }
    }
    if (childWide) continue;
    rows.push({
      tag: e.tagName.toLowerCase(),
      cls: String(e.className).slice(0, 40),
      text: (e.textContent || '').trim().slice(0, 44),
      w: Math.round(r.width),
      left: Math.round(r.left),
      right: Math.round(r.right),
      sw: e.scrollWidth,
    });
  }
  return { docW: document.documentElement.scrollWidth, leaves: rows.slice(0, 25) };
}
"""

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(f"{BASE}/lobby", wait_until="networkidle", timeout=30000)
    import time
    room_name = f"Ov 390 v5 {int(time.time())}"
    page.get_by_role("textbox", name="Название новой комнаты").fill(room_name)
    page.get_by_role("button", name="Создать комнату").click()
    row = page.locator('[data-testid="lobby-room-row"]').filter(has_text=room_name)
    row.wait_for(state="visible", timeout=10000)
    row.get_by_role("button", name="Войти").click()
    row.get_by_test_id("room-joined-badge").wait_for(state="visible", timeout=10000)
    page.wait_for_timeout(300)
    info = page.evaluate(JS)
    print("docW (AppBar скрыт) =", info["docW"])
    for l in info["leaves"]:
        print(l)
    browser.close()
