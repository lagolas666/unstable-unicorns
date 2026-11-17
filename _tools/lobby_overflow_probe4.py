# -*- coding: utf-8 -*-
"""Диагностика v4: вычисленные стили цепочки предков wood-table img + боксы 586."""
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:5173"

JS = """
() => {
  const img = document.querySelector('img[src*="wood-table"]');
  const chain = [];
  let el = img;
  while (el && el !== document.body) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    chain.push({
      cls: String(el.className).slice(0, 28),
      tag: el.tagName.toLowerCase(),
      display: cs.display,
      width: cs.width,
      minW: cs.minWidth,
      maxW: cs.maxWidth,
      ovX: cs.overflowX,
      flex: cs.flex,
      padL: cs.paddingLeft,
      padR: cs.paddingRight,
      left: Math.round(r.left),
      right: Math.round(r.right),
      sw: el.scrollWidth,
    });
    el = el.parentElement;
  }
  return chain;
}
"""

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(f"{BASE}/lobby", wait_until="networkidle", timeout=30000)
    page.get_by_role("textbox", name="Название новой комнаты").fill("Ov 390 v4")
    page.get_by_role("button", name="Создать комнату").click()
    page.get_by_test_id("lobby-room-row").first.wait_for(state="visible", timeout=10000)
    page.get_by_role("button", name="Войти").first.click()
    page.get_by_test_id("room-joined-badge").first.wait_for(state="visible", timeout=10000)
    page.wait_for_timeout(300)
    for lvl, item in enumerate(reversed(page.evaluate(JS))):
        print(lvl, item)
    browser.close()
