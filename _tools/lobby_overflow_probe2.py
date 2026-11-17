# -*- coding: utf-8 -*-
"""Диагностика v2: цепочка элементов, задающих ширину 586 на /lobby (vw 390)."""
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:5173"

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(f"{BASE}/lobby", wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(1000)
    info = page.evaluate(
        """
        () => {
          const doc = document.documentElement;
          const docW = doc.scrollWidth;
          // Спускаемся от body по детям, чей scrollWidth/rect шире вьюхи
          const chain = [];
          let el = document.body;
          while (el && el !== null) {
            const r = el.getBoundingClientRect();
            chain.push({
              tag: el.tagName.toLowerCase(),
              cls: String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className).slice(0, 40),
              w: Math.round(r.width),
              right: Math.round(r.right),
              sw: el.scrollWidth,
            });
            // самый широкий ребёнок
            let best = null;
            for (const c of el.children) {
              const cr = c.getBoundingClientRect();
              if (!best || cr.right > best.getBoundingClientRect().right) best = c;
            }
            if (!best || best.getBoundingClientRect().right <= 391) break;
            el = best;
          }
          // Все элементы с right > 391, у которых нет детей с right > 391 (листья переполнения)
          const leaves = [];
          for (const e of document.querySelectorAll('*')) {
            const r = e.getBoundingClientRect();
            if (r.right <= 391) continue;
            let childWide = false;
            for (const c of e.children) {
              if (c.getBoundingClientRect().right > 391) { childWide = true; break; }
            }
            if (!childWide) {
              leaves.push({
                tag: e.tagName.toLowerCase(),
                cls: String(e.className).slice(0, 36),
                text: (e.textContent || '').trim().slice(0, 50),
                w: Math.round(r.width),
                left: Math.round(r.left),
                right: Math.round(r.right),
              });
            }
          }
          return { docW, chain, leaves: leaves.slice(0, 20) };
        }
        """
    )
    print("docW =", info["docW"])
    print("--- chain (body -> widest child) ---")
    for c in info["chain"]:
        print(c)
    print("--- leaves переполнения ---")
    for l in info["leaves"]:
        print(l)
    browser.close()
