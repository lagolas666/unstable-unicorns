# -*- coding: utf-8 -*-
"""Диагностика v3: кто реально раздувает scrollWidth до 586 после создания комнаты."""
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:5173"

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(f"{BASE}/lobby", wait_until="networkidle", timeout=30000)
    page.get_by_role("textbox", name="Название новой комнаты").fill("Ov 390")
    page.get_by_role("button", name="Создать комнату").click()
    page.get_by_test_id("lobby-room-row").first.wait_for(state="visible", timeout=10000)
    page.get_by_role("button", name="Войти").first.click()
    page.get_by_test_id("room-joined-badge").first.wait_for(state="visible", timeout=10000)
    page.evaluate("document.querySelector('header') && (document.querySelector('header').style.display = 'none')")
    page.wait_for_timeout(300)
    info = page.evaluate(
        """
        () => {
          // Элементы вне header, чей scrollWidth > 390, с ближайшим overflow-предком
          const rows = [];
          for (const e of document.querySelectorAll('body *')) {
            if (e.closest('header')) continue;
            if (e.scrollWidth <= 391 && e.getBoundingClientRect().right <= 391) continue;
            let clip = null;
            let p = e.parentElement;
            while (p) {
              const ov = getComputedStyle(p).overflowX;
              if (ov === 'hidden' || ov === 'clip' || ov === 'auto' || ov === 'scroll') { clip = p.tagName + '.' + String(p.className).slice(0, 30); break; }
              p = p.parentElement;
            }
            rows.push({
              tag: e.tagName.toLowerCase(),
              cls: String(e.className).slice(0, 44),
              text: (e.textContent || '').trim().slice(0, 36),
              sw: e.scrollWidth,
              right: Math.round(e.getBoundingClientRect().right),
              clip,
            });
          }
          return { docW: document.documentElement.scrollWidth, rows: rows.slice(0, 30) };
        }
        """
    )
    print("docW =", info["docW"])
    for r in info["rows"]:
        print(r)
    browser.close()
