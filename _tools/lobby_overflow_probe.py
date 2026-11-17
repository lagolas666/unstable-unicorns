# -*- coding: utf-8 -*-
"""Диагностика: какие элементы шире вьюхи 390 на /lobby."""
import pathlib

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:5173"

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": 390, "height": 844})
    page.goto(f"{BASE}/lobby", wait_until="networkidle", timeout=30000)
    culprits = page.evaluate(
        """
        () => {
          const out = [];
          const w = window.innerWidth;
          for (const el of document.querySelectorAll('*')) {
            const r = el.getBoundingClientRect();
            if (r.width > w + 1 || r.right > w + 1) {
              out.push({
                tag: el.tagName.toLowerCase(),
                cls: String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className).slice(0, 60),
                text: (el.textContent || '').trim().slice(0, 40),
                w: Math.round(r.width),
                right: Math.round(r.right),
              });
            }
          }
          return out.slice(0, 25);
        }
        """
    )
    for c in culprits:
        print(c)
    # Те же замеры без AppBar: если стало чисто — переполнение создаёт App.tsx,
    # а контент Lobby сам по себе укладывается во вьюху.
    sw0 = page.evaluate("document.documentElement.scrollWidth")
    page.evaluate("document.querySelector('header') && (document.querySelector('header').style.display = 'none')")
    sw1 = page.evaluate("document.documentElement.scrollWidth")
    print({"scrollWidth_with_header": sw0, "scrollWidth_without_header": sw1})
    browser.close()
