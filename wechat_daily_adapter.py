#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wechat_daily_adapter.py —— 将桌面端研究报告 HTML 转换为微信公众号编辑器兼容、
手机竖屏友好的版本。

为什么需要转换：
  微信公众号编辑器会剥离 <style> 样式块、class 选择器、媒体查询、script、
  grid/flex 布局与大部分 SVG。本脚本把全部视觉样式"内联化"，把多栏网格
  降级为单列卡片流，把内嵌 SVG 图表渲染成 PNG 图片，使粘贴进公众号后台后
  在各类手机（iOS/Android、大小屏、深色模式除外）上保持一致的可读性。

用法：
  python wechat_daily_adapter.py 报告.html
  python wechat_daily_adapter.py 报告.html -o 输出.html --fragment --clipboard

输出：
  1) *_微信公众号版.html   完整预览文件（浏览器打开即为手机宽度预览，
                           页面内 Ctrl+A / Ctrl+C 后粘贴到公众号后台即可）
  2) --fragment 时额外输出 *_正文片段.html（仅 <section id="wx-root"> 正文，
                           供第三方编辑器/接口使用）
  3) --clipboard 时把正文以富文本(HTML)格式写入系统剪贴板，可直接粘贴

依赖：
  beautifulsoup4（必需）、pillow（可选）。若缺失，脚本会提示安装命令；
  本目录已内置 .wechat_lib 依赖目录，脚本自动加载。
  SVG 转 PNG 使用本机 Microsoft Edge 无头模式，无需额外安装。
"""

import argparse
import base64
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
LIB = HERE / ".wechat_lib"
if LIB.is_dir():
    sys.path.insert(0, str(LIB))

try:
    from bs4 import BeautifulSoup, NavigableString
except ImportError:
    sys.exit(
        "缺少依赖 beautifulsoup4。请在脚本目录执行：\n"
        '  python -m pip install --target ".wechat_lib" beautifulsoup4 pillow'
    )

# ---------------------------------------------------------------- 调色板 ---
INK = "#17212b"
MUTED = "#66717d"
NAVY = "#18324b"
BLUE = "#2d6e9f"
LINE = "#e8e4dc"

PILL_COLORS = {
    "red": ("#b43c37", "#fff0ee"),
    "orange": ("#bd6b16", "#fff4e7"),
    "blue": ("#2d6e9f", "#edf5fb"),
    "green": ("#28785b", "#edf7f1"),
    "gray": ("#6b7280", "#f2f3f4"),
    "grey": ("#6b7280", "#f2f3f4"),
}

ROOT_STYLE = (
    "margin:0;padding:0;max-width:100%;box-sizing:border-box;"
    "font-family:-apple-system,BlinkMacSystemFont,'Helvetica Neue',"
    "'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;"
    "font-size:16px;color:#17212b;line-height:1.8;letter-spacing:0.3px;"
    "word-wrap:break-word;background-color:#ffffff;"
)

# 内联样式中不允许保留的属性（公众号会剥离或引起布局错乱）
DROP_PROPS = {
    "position", "top", "left", "right", "bottom", "float", "clear",
    "transform", "animation", "transition", "box-shadow", "overflow",
    "overflow-x", "overflow-y", "cursor", "grid-column", "grid-row",
    "grid-template-columns", "grid-template-rows", "gap", "flex",
    "flex-direction", "flex-wrap", "align-items", "justify-content",
    "scroll-behavior", "min-width",
}


def parse_style(text):
    out = {}
    for part in (text or "").split(";"):
        if ":" in part:
            k, v = part.split(":", 1)
            out[k.strip().lower()] = v.strip()
    return out


def fmt_style(d):
    return ";".join(f"{k}:{v}" for k, v in d.items())


def sanitize(d):
    out = {}
    for k, v in d.items():
        if k in DROP_PROPS:
            continue
        if k == "display" and v in ("flex", "grid", "inline-flex", "inline-grid"):
            continue
        if "clamp(" in v or "var(" in v:
            continue
        out[k] = v
    return out


def set_style(el, style_str):
    """整体替换样式（结构元素），并打标避免被通用规则覆盖。"""
    el["style"] = style_str
    el["data-wx"] = "1"


def merge_style(el, defaults):
    """通用元素：原有内联样式优先，缺省值补齐。"""
    cur = sanitize(parse_style(el.get("style", "")))
    for k, v in defaults.items():
        cur.setdefault(k, v)
    el["style"] = fmt_style(cur)


def classes(el):
    return el.get("class", []) or []


def has(el, name):
    return name in classes(el)


def pick_color(el, default="gray"):
    for c in classes(el):
        if c in PILL_COLORS:
            return c
    return default


def rename(el, name):
    el.name = name


# ------------------------------------------------------------ 结构转换 ---
def convert_hero(soup, stats):
    for hero in soup.find_all("header"):
        rename(hero, "section")
        set_style(hero,
                  "background-color:#18324b;border-radius:12px;"
                  "padding:22px 18px;margin:0 0 18px;color:#ffffff;")
        for eb in hero.select(".eyebrow"):
            rename(eb, "section")
            set_style(eb, "font-size:11px;letter-spacing:2px;color:#a9d7ef;"
                          "font-weight:700;margin:0 0 4px;line-height:1.6;")
        for h1 in hero.find_all("h1"):
            set_style(h1, "font-size:24px;line-height:1.35;color:#ffffff;"
                          "font-weight:800;margin:6px 0 10px;letter-spacing:0;")
        for p in hero.find_all("p", recursive=False):
            set_style(p, "font-size:15px;line-height:1.75;color:#d8e5ee;margin:0;")
        for sub in hero.select(".sub"):
            rename(sub, "p")
            set_style(sub, "font-size:15px;line-height:1.75;color:#d8e5ee;margin:0;")
        for meta in hero.select(".meta"):
            rename(meta, "section")
            set_style(meta, "margin:14px 0 0;")
            for span in meta.find_all("span", recursive=False):
                rename(span, "p")
                set_style(span, "font-size:12px;color:#d7e4ec;margin:0;line-height:1.9;")
        stats["hero"] += 1


def convert_section_heads(soup, stats):
    for head in soup.select(".section-head"):
        rename(head, "section")
        set_style(head, "margin:26px 0 12px;padding-left:10px;"
                        "border-left:4px solid #2d6e9f;")
        for h2 in head.find_all("h2"):
            set_style(h2, "font-size:19px;color:#18324b;font-weight:800;"
                          "margin:0;line-height:1.4;")
        for sub in head.select(".sub"):
            set_style(sub, "display:block;font-size:12px;color:#66717d;"
                           "margin-top:3px;line-height:1.6;")
        stats["sections"] += 1


def convert_cards(soup, stats):
    for card in soup.select(".card"):
        rename(card, "section")
        border_left = ""
        bg = "#ffffff"
        if has(card, "alarm"):
            if has(card, "redline"):
                border_left = "border-left:4px solid #b43c37;"
                bg = "#fff8f6"
            elif has(card, "blueline"):
                border_left = "border-left:4px solid #2d6e9f;"
                bg = "#f5f9fc"
            else:
                border_left = "border-left:4px solid #bd6b16;"
                bg = "#fffaf3"
        set_style(card,
                  f"background-color:{bg};border:1px solid {LINE};"
                  f"{border_left}border-radius:12px;padding:16px 14px;"
                  "margin:12px 0;")
        stats["cards"] += 1


def convert_alert_titles(soup):
    for at in soup.select(".alert-title"):
        rename(at, "section")
        set_style(at, "margin:0 0 8px;line-height:1.7;")


def convert_scenarios(soup):
    tops = {"base": BLUE, "bull": "#28785b", "bear": "#bd6b16"}
    for sc in soup.select(".scenario"):
        rename(sc, "section")
        top = tops.get(next((c for c in classes(sc) if c in tops), ""), None)
        extra = f"border-top:4px solid {top};" if top else ""
        base = sanitize(parse_style(sc.get("style", "")))
        base.pop("border-top", None)
        set_style(sc,
                  "background-color:#ffffff;border:1px solid #e8e4dc;"
                  f"{extra}border-radius:12px;padding:14px;margin:12px 0;"
                  + fmt_style(base))
        for prob in sc.select(".prob"):
            rename(prob, "section")
            set_style(prob, "font-size:22px;font-weight:800;color:#18324b;"
                            "margin:4px 0;line-height:1.3;")
        for h4 in sc.find_all("h4"):
            set_style(h4, "font-size:15px;color:#18324b;font-weight:700;"
                          "margin:8px 0 5px;line-height:1.5;")


def convert_metric_grids(soup, stats):
    """指标卡网格 → 两列表格（表格是公众号里最稳定的多栏方案）。"""
    for grid in soup.select(".metric-grid"):
        metrics = grid.find_all("div", class_="metric", recursive=False)
        if not metrics:
            grid.unwrap()
            continue
        table = soup.new_tag("table")
        set_style(table, "width:100%;border-collapse:separate;border-spacing:8px;"
                         "margin:8px 0;table-layout:fixed;")
        cols = 2
        for i in range(0, len(metrics), cols):
            tr = soup.new_tag("tr")
            row = metrics[i:i + cols]
            for m in row:
                td = soup.new_tag("td")
                set_style(td, "background-color:#f7f8f8;border:1px solid #eceff0;"
                              "padding:10px 12px;vertical-align:top;width:50%;")
                for label in m.select(".label"):
                    rename(label, "p")
                    set_style(label, "font-size:11px;color:#66717d;margin:0;line-height:1.5;")
                for value in m.select(".value"):
                    rename(value, "p")
                    old = sanitize(parse_style(value.get("style", "")))
                    st = {"font-size": "22px", "font-weight": "800", "color": NAVY,
                          "margin": "3px 0", "line-height": "1.3"}
                    st.update(old)
                    set_style(value, fmt_style(st))
                for change in m.select(".change"):
                    rename(change, "p")
                    color = {"up": "#b43c37", "down": "#28785b"}.get(pick_color(change, "neutral"), MUTED)
                    if has(change, "neutral"):
                        color = MUTED
                    set_style(change, f"font-size:11px;font-weight:700;color:{color};"
                                      "margin:0;line-height:1.5;")
                for note in m.select(".kpi-note"):
                    rename(note, "p")
                    set_style(note, "font-size:11px;color:#66717d;margin:2px 0 0;line-height:1.5;")
                for child in list(m.children):
                    td.append(child.extract())
                m.decompose()
                tr.append(td)
            if len(row) < cols:  # 补齐空单元格，保持列宽一致
                for _ in range(cols - len(row)):
                    td = soup.new_tag("td")
                    set_style(td, "border:0;padding:0;")
                    tr.append(td)
            table.append(tr)
        grid.replace_with(table)
        stats["metric_tables"] += 1


def convert_callouts(soup):
    variants = {
        "warn": ("#fff4e7", "#f5dfc6"),
        "info": ("#edf5fb", "#d8e7f2"),
        "good": ("#edf7f1", "#d9ebdf"),
    }
    for co in soup.select(".callout"):
        rename(co, "section")
        bg, bd = variants.get(next((c for c in classes(co) if c in variants), ""),
                              ("#f6f7f7", "#e8ecee"))
        set_style(co, f"background-color:{bg};border:1px solid {bd};"
                      "border-radius:10px;padding:12px 14px;margin:10px 0;"
                      "font-size:14px;line-height:1.75;color:#17212b;")


def convert_riskrows(soup):
    for row in soup.select(".riskrow"):
        rename(row, "section")
        set_style(row, "padding:9px 0;border-bottom:1px solid #efede8;line-height:1.7;")
        for num in row.select(".risknum"):
            rename(num, "span")
            set_style(num, "font-size:12px;font-weight:800;color:#66717d;margin-right:8px;")
        for child in row.find_all("div", recursive=False):
            child.unwrap()


def convert_sources(soup):
    for src in soup.select(".source"):
        rename(src, "section")
        set_style(src, "border:1px solid #ece9e3;border-radius:10px;"
                       "padding:9px 11px;margin:8px 0;background-color:#ffffff;"
                       "font-size:12px;line-height:1.7;")
        for kind in src.select(".kind"):
            set_style(kind, "display:block;color:#66717d;font-size:10px;"
                            "margin-top:2px;line-height:1.5;")


def convert_legends(soup):
    for lg in soup.select(".legend"):
        rename(lg, "section")
        set_style(lg, "font-size:12px;color:#66717d;margin:6px 0 0;line-height:1.8;")
        for span in lg.find_all("span", recursive=False):
            merge_style(span, {"display": "inline-block", "margin-right": "12px"})
            span["data-wx"] = "1"
        for i in lg.find_all("i"):
            rename(i, "span")
            old = sanitize(parse_style(i.get("style", "")))
            st = {"display": "inline-block", "width": "16px", "height": "3px",
                  "margin-right": "5px", "vertical-align": "middle", "border-radius": "2px"}
            st.update(old)
            set_style(i, fmt_style(st))


def convert_footer(soup):
    for ft in list(soup.select(".footer")) + soup.find_all("footer"):
        rename(ft, "section")
        set_style(ft, "margin:28px 0 0;padding:16px 4px;border-top:1px solid #e8e4dc;"
                      "color:#66717d;font-size:12px;line-height:1.8;")
        for st in ft.find_all("strong"):
            set_style(st, "font-weight:700;color:#43515e;")


def convert_dividers(soup):
    for dv in soup.select(".divider"):
        rename(dv, "section")
        set_style(dv, "border-top:1px solid #e8e4dc;margin:14px 0;height:0;font-size:0;")


def convert_h2(soup, stats):
    """新版模板的章节标题是裸 h2（无 .section-head 包裹）。"""
    for h2 in soup.find_all("h2"):
        if h2.find_parent(class_="section-head"):
            continue  # 旧模板已由 convert_section_heads 处理
        set_style(h2, "font-size:19px;color:#18324b;font-weight:800;line-height:1.4;"
                      "margin:26px 0 12px;padding-left:10px;border-left:4px solid #2d6e9f;")
        stats["sections"] += 1


def convert_alerts(soup):
    variants = {
        "red": ("#fff0ef", "#ae3939"),
        "blue": ("#edf5fb", "#2e6f9e"),
        "orange": ("#fff3e6", "#a85f16"),
    }
    for al in soup.select(".alert"):
        rename(al, "section")
        bg, bd = variants.get(next((c for c in classes(al) if c in variants), ""),
                              variants["orange"])
        set_style(al, f"background-color:{bg};border-left:4px solid {bd};"
                      "border-radius:10px;padding:12px 14px;margin:10px 0;"
                      "font-size:14px;line-height:1.75;color:#17212b;")


def convert_probs(soup):
    for pr in soup.select(".prob"):
        rename(pr, "section")
        set_style(pr, "font-size:24px;font-weight:800;color:#18324b;"
                      "margin:4px 0;line-height:1.3;")


def _kpi_cell(soup, m):
    td = soup.new_tag("td")
    set_style(td, "background-color:#f7f8f8;border:1px solid #eceff0;"
                  "padding:10px 12px;vertical-align:top;width:50%;")
    for lab in m.select(".lab"):
        rename(lab, "p")
        set_style(lab, "font-size:11px;color:#66717d;margin:0;line-height:1.5;")
    for val in m.select(".val"):
        rename(val, "p")
        set_style(val, "font-size:22px;font-weight:800;color:#18324b;"
                       "margin:3px 0;line-height:1.3;")
    for chg in m.select(".chg"):
        rename(chg, "p")
        set_style(chg, "font-size:11px;font-weight:700;color:#28785b;"
                       "margin:0;line-height:1.5;")
    for note in m.select(".note"):
        rename(note, "p")
        set_style(note, "font-size:11px;color:#66717d;margin:2px 0 0;line-height:1.5;")
    for child in list(m.children):
        td.append(child.extract())
    m.decompose()
    return td


def convert_kpi_grids(soup, stats):
    """新版模板指标卡（.card.kpi）网格 → 两列表格。"""
    for grid in soup.select(".grid"):
        kpis = [c for c in grid.find_all("div", recursive=False) if has(c, "kpi")]
        if not kpis:
            continue
        table = soup.new_tag("table")
        set_style(table, "width:100%;border-collapse:separate;border-spacing:8px;"
                         "margin:8px 0;table-layout:fixed;")
        cols = 2
        for i in range(0, len(kpis), cols):
            tr = soup.new_tag("tr")
            row = kpis[i:i + cols]
            for m in row:
                tr.append(_kpi_cell(soup, m))
            for _ in range(cols - len(row)):
                td = soup.new_tag("td")
                set_style(td, "border:0;padding:0;")
                tr.append(td)
            table.append(tr)
        grid.replace_with(table)
        stats["metric_tables"] += 1


def convert_scenario_cards(soup):
    tops = {"bull": "#2c8462", "bear": "#b66a18"}
    for sc in soup.select(".card.scenario"):
        top = tops.get(next((c for c in classes(sc) if c in tops), ""), "#496d8a")
        base = sanitize(parse_style(sc.get("style", "")))
        base.pop("border-top", None)
        set_style(sc, "background-color:#ffffff;border:1px solid #e8e4dc;"
                      f"border-top:4px solid {top};border-radius:12px;"
                      "padding:14px;margin:12px 0;" + fmt_style(base))


# ------------------------------------------------------------ 通用规则 ---
def generic_pass(soup, stats):
    for el in soup.find_all(True):
        if el.get("data-wx"):
            continue
        name = el.name
        if name == "h1":
            merge_style(el, {"font-size": "22px", "color": NAVY, "font-weight": "800",
                             "line-height": "1.4", "margin": "18px 0 10px"})
        elif name == "h3":
            merge_style(el, {"font-size": "17px", "color": NAVY, "font-weight": "700",
                             "line-height": "1.5", "margin": "0 0 10px"})
        elif name == "h4":
            merge_style(el, {"font-size": "15px", "color": NAVY, "font-weight": "700",
                             "line-height": "1.5", "margin": "14px 0 6px"})
        elif name == "p":
            if has(el, "lead"):
                merge_style(el, {"font-size": "17px", "font-weight": "700",
                                 "line-height": "1.7", "color": INK, "margin": "10px 0"})
            elif has(el, "small") or has(el, "source-note") or has(el, "note"):
                merge_style(el, {"font-size": "13px", "color": MUTED,
                                 "line-height": "1.7", "margin": "8px 0"})
            else:
                merge_style(el, {"font-size": "16px", "color": INK, "line-height": "1.8",
                                 "margin": "10px 0", "text-align": "justify"})
        elif name in ("ul", "ol"):
            merge_style(el, {"margin": "8px 0", "padding-left": "22px"})
        elif name == "li":
            merge_style(el, {"font-size": "16px", "line-height": "1.8",
                             "margin": "6px 0", "color": INK})
        elif name == "table":
            merge_style(el, {"width": "100%", "border-collapse": "collapse",
                             "font-size": "13px", "margin": "10px 0",
                             "table-layout": "fixed", "word-break": "break-word"})
            # 新版模板默认右对齐、首列左对齐；旧版用 .num 类标记数字列
            right_default = bool(el.find_parent(class_="tbl"))
            for cell in el.find_all(["th", "td"]):
                first = cell.find_previous_sibling(["th", "td"]) is None
                cell["data-wx-align"] = "left" if (first or not right_default) else "right"
            stats["tables"] += 1
        elif name == "th":
            merge_style(el, {"font-size": "12px", "color": "#5e6871",
                             "background-color": "#f5f6f5", "font-weight": "700",
                             "padding": "8px 8px", "border": "1px solid #e8e4dc",
                             "text-align": el.get("data-wx-align")
                             or ("right" if has(el, "num") else "left"),
                             "line-height": "1.5"})
        elif name == "td":
            color = INK
            if has(el, "up"):
                color = "#b43c37"
            elif has(el, "down"):
                color = "#28785b"
            merge_style(el, {"font-size": "13px", "padding": "8px 8px",
                             "border": "1px solid #ece9e3", "line-height": "1.6",
                             "color": color, "vertical-align": "top",
                             "word-break": "break-word",
                             "text-align": el.get("data-wx-align")
                             or ("right" if has(el, "num") else "left")})
        elif name in ("strong", "b"):
            merge_style(el, {"font-weight": "700"})
        elif name == "a":
            el.attrs.pop("target", None)
            el.attrs.pop("rel", None)
            merge_style(el, {"color": BLUE, "text-decoration": "none",
                             "word-break": "break-all"})
            stats["links"] += 1
        elif name == "img":
            merge_style(el, {"max-width": "100%", "height": "auto",
                             "display": "block", "margin": "8px 0", "border-radius": "8px"})
        elif name == "span":
            if has(el, "pill"):
                fg, bg = PILL_COLORS[pick_color(el)]
                merge_style(el, {"display": "inline-block", "font-size": "11px",
                                 "font-weight": "700", "padding": "3px 9px",
                                 "border-radius": "999px", "color": fg,
                                 "background-color": bg, "line-height": "1.5",
                                 "margin": "2px 4px 2px 0", "white-space": "nowrap"})
            elif has(el, "tag"):
                fg, bg = PILL_COLORS[pick_color(el)]
                merge_style(el, {"display": "inline-block", "font-size": "10px",
                                 "font-weight": "700", "color": fg,
                                 "background-color": bg,
                                 "padding": "2px 7px", "border-radius": "6px"})
            elif has(el, "tiny"):
                merge_style(el, {"font-size": "11px", "color": MUTED})
            elif has(el, "small"):
                merge_style(el, {"font-size": "12px", "color": MUTED})
            elif has(el, "highlight"):
                merge_style(el, {"color": "#bd6b16", "font-weight": "700"})
            elif has(el, "muted") or has(el, "note"):
                merge_style(el, {"color": MUTED, "font-size": "12px"})
            elif has(el, "mono"):
                merge_style(el, {"font-size": "11px"})
            elif has(el, "nowrap"):
                merge_style(el, {"white-space": "nowrap"})
        elif name == "i":
            if has(el, "dot"):
                rename(el, "span")
                set_style(el, "display:inline-block;width:6px;height:6px;"
                              "background-color:#8fc5e4;border-radius:50%;"
                              "margin-right:6px;vertical-align:middle;")
        elif name == "div":
            if has(el, "small"):
                rename(el, "section")
                set_style(el, "font-size:13px;color:#66717d;line-height:1.7;margin-top:3px;")
            elif has(el, "muted") or has(el, "note"):
                rename(el, "section")
                set_style(el, "font-size:12px;color:#66717d;line-height:1.7;margin:4px 0;")
            elif has(el, "eyebrow"):
                rename(el, "section")
                set_style(el, "font-size:11px;letter-spacing:2px;color:#2d6e9f;"
                              "font-weight:700;margin:0 0 4px;")
            else:
                rename(el, "section")


# ----------------------------------------------------------- SVG 渲染 ---
def _load_font(px):
    try:
        from PIL import ImageFont
    except ImportError:
        return None
    windir = os.environ.get("SystemRoot", r"C:\Windows")
    for name in ("msyh.ttc", "msyhbd.ttc", "segoeui.ttf", "arial.ttf"):
        p = Path(windir) / "Fonts" / name
        if p.is_file():
            try:
                return ImageFont.truetype(str(p), px)
            except Exception:
                continue
    return None


def _draw_polyline(draw, pts, color, width, dash=None):
    if dash and len(dash) == 2:
        on, off = dash
        for i in range(len(pts) - 1):
            x1, y1 = pts[i]
            x2, y2 = pts[i + 1]
            dist = math.hypot(x2 - x1, y2 - y1)
            if dist == 0:
                continue
            ux, uy = (x2 - x1) / dist, (y2 - y1) / dist
            t = 0.0
            while t < dist:
                t2 = min(t + on, dist)
                draw.line([(x1 + ux * t, y1 + uy * t), (x1 + ux * t2, y1 + uy * t2)],
                          fill=color, width=width)
                t = t2 + off
    else:
        draw.line(pts, fill=color, width=width, joint="curve")


def render_svg_pillow(svg, width):
    """纯 Python 后备渲染：解析常见 SVG 图元并用 Pillow 绘制为 PNG。
    支持 rect/line/polyline/circle/text，覆盖收益率曲线类图表。"""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        return None
    vb = (svg.get("viewbox") or svg.get("viewBox") or "0 0 760 330").split()
    try:
        vw, vh = float(vb[2]), float(vb[3])
    except (ValueError, IndexError):
        vw, vh = 760.0, 330.0
    scale = width / vw
    height = max(1, round(vh * scale))
    img = Image.new("RGB", (width, height), "#ffffff")
    draw = ImageDraw.Draw(img)
    font_cache = {}

    def font(px):
        key = max(8, round(px * scale))
        if key not in font_cache:
            font_cache[key] = _load_font(key)
        return font_cache[key]

    def pt(x, y):
        return (float(x) * scale, float(y) * scale)

    def color(c, default=None):
        if not c or c == "none":
            return default
        return c

    def eff(el, attr, default=None):
        """SVG 属性继承：stroke/fill 等常写在父级 <g> 上，需向上查找。"""
        cur = el
        while cur is not None and getattr(cur, "name", None) not in (None, "[document]"):
            v = cur.get(attr)
            if v is not None:
                return v
            cur = cur.parent
        return default

    for el in svg.find_all(True):
        name = el.name
        if name == "rect":
            x, y = float(el.get("x", 0)), float(el.get("y", 0))
            w, h = float(el.get("width", 0)), float(el.get("height", 0))
            fill = color(eff(el, "fill"))
            if fill:
                x1, y1 = pt(x, y)
                draw.rectangle([x1, y1, x1 + w * scale, y1 + h * scale], fill=fill)
        elif name == "line":
            stroke = color(eff(el, "stroke"), "#000000")
            w = max(1, round(float(eff(el, "stroke-width", 1)) * scale))
            draw.line([pt(el.get("x1", 0), el.get("y1", 0)),
                       pt(el.get("x2", 0), el.get("y2", 0))], fill=stroke, width=w)
        elif name == "polyline":
            pts = []
            for pair in (el.get("points") or "").split():
                xy = pair.split(",")
                if len(xy) == 2:
                    pts.append(pt(xy[0], xy[1]))
            stroke = color(eff(el, "stroke"))
            if pts and stroke:
                w = max(1, round(float(eff(el, "stroke-width", 2)) * scale))
                dash = None
                dash_raw = eff(el, "stroke-dasharray")
                if dash_raw:
                    try:
                        dash = [float(v) * scale for v in
                                re.split(r"[ ,]+", dash_raw.strip())][:2]
                    except ValueError:
                        dash = None
                _draw_polyline(draw, pts, stroke, w, dash)
        elif name == "circle":
            cx, cy, r = (float(el.get(k, 0)) for k in ("cx", "cy", "r"))
            fill = color(eff(el, "fill"), "#000000")
            x, y = pt(cx, cy)
            rr = r * scale
            draw.ellipse([x - rr, y - rr, x + rr, y + rr], fill=fill)
        elif name == "text":
            txt = el.get_text()
            fill = color(eff(el, "fill"), "#000000")
            x, y = pt(el.get("x", 0), el.get("y", 0))
            f = font(float(eff(el, "font-size", 11)))
            anchor = eff(el, "text-anchor", "start")
            if f is not None:
                try:
                    bbox = draw.textbbox((0, 0), txt, font=f)
                    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
                except Exception:
                    tw, th = len(txt) * f.size * 0.6, f.size
                if anchor == "end":
                    x -= tw
                elif anchor == "middle":
                    x -= tw / 2
                draw.text((x, y - th * 0.85), txt, fill=fill, font=f)
    import io
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def find_edge():
    for var in ("ProgramFiles(x86)", "ProgramFiles", "LocalAppData"):
        base = os.environ.get(var)
        if not base:
            continue
        p = Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
        if p.is_file():
            return str(p)
    return shutil.which("msedge")


def render_svgs(soup, stats, workdir, images_dir=None):
    """把内嵌 SVG 渲染为 PNG（1080px 宽，手机高清屏友好）。
    优先用 Edge 无头截图；受限环境下自动退回纯 Python(Pillow) 绘制。"""
    svgs = soup.find_all("svg")
    if not svgs:
        return
    edge = find_edge()
    for idx, svg in enumerate(svgs, 1):
        vb = (svg.get("viewbox") or svg.get("viewBox") or "0 0 760 330").split()
        try:
            vw, vh = float(vb[2]), float(vb[3])
        except (ValueError, IndexError):
            vw, vh = 760.0, 330.0
        width = 1080
        height = max(1, round(width * vh / vw))
        data = None
        if edge:
            page = (
                '<!doctype html><html><head><meta charset="utf-8">'
                "<style>html,body{margin:0;padding:0;background:#ffffff;}"
                f"svg{{display:block;width:{width}px;height:{height}px;}}</style>"
                f"</head><body>{svg}</body></html>"
            )
            page_path = workdir / f"chart_{idx}.html"
            png_path = workdir / f"chart_{idx}.png"
            page_path.write_text(page, encoding="utf-8")
            for mode in ("--headless=new", "--headless"):
                cmd = [edge, mode, "--disable-gpu", "--hide-scrollbars",
                       "--force-device-scale-factor=1", "--mute-audio",
                       f"--user-data-dir={workdir / 'edge_profile'}",
                       f"--screenshot={png_path}",
                       f"--window-size={width},{height}", page_path.as_uri()]
                try:
                    subprocess.run(cmd, capture_output=True, timeout=60)
                except (subprocess.TimeoutExpired, OSError):
                    continue
                if png_path.is_file() and png_path.stat().st_size > 0:
                    data = png_path.read_bytes()
                    break
        if data is None:
            data = render_svg_pillow(svg, width)
        if data is None:
            print(f"  [警告] 第 {idx} 个 SVG 无法渲染，原样保留（公众号可能无法显示）。")
            stats["svg_kept"] += 1
            continue
        if images_dir is not None:
            out_png = images_dir / f"chart_{idx}.png"
            out_png.write_bytes(data)
            src = out_png.name
        else:
            src = "data:image/png;base64," + base64.b64encode(data).decode("ascii")
        img = soup.new_tag("img", src=src, alt=svg.get("aria-label", f"图表{idx}"))
        img["style"] = ("max-width:100%;height:auto;display:block;"
                        "margin:8px 0;border-radius:8px;")
        img["data-wx"] = "1"
        svg.replace_with(img)
        stats["svg_rendered"] += 1


# ------------------------------------------------------------- 主流程 ---
def convert(html_text, workdir, images_dir=None, no_images=False):
    soup = BeautifulSoup(html_text, "html.parser")
    stats = {"removed": 0, "hero": 0, "sections": 0, "cards": 0, "tables": 0,
             "links": 0, "metric_tables": 0, "svg_rendered": 0, "svg_kept": 0}

    # 1. 移除脚本与交互元素（公众号不支持）
    for sel in ("script", "button", ".actions", ".topbar"):
        for el in soup.select(sel):
            el.decompose()
            stats["removed"] += 1

    # 2. SVG → PNG（需要在拆掉 .chartbox 之前定位）
    if not no_images:
        render_svgs(soup, stats, workdir, images_dir)

    # 3. 指标网格先转成两列表格（须在拆布局容器之前，否则 .grid 已不存在）
    convert_metric_grids(soup, stats)
    convert_kpi_grids(soup, stats)

    # 4. 拆掉纯布局容器
    for sel in (".wrap", ".grid", ".table-wrap", ".twocol", ".source-list",
                ".chartbox", ".tbl", ".cols"):
        for el in soup.select(sel):
            el.unwrap()

    # 4. 结构元素内联样式化
    convert_hero(soup, stats)
    convert_section_heads(soup, stats)
    convert_h2(soup, stats)
    convert_cards(soup, stats)
    convert_alert_titles(soup)
    convert_alerts(soup)
    convert_scenarios(soup)
    convert_scenario_cards(soup)
    convert_probs(soup)
    convert_callouts(soup)
    convert_riskrows(soup)
    convert_sources(soup)
    convert_legends(soup)
    convert_footer(soup)
    convert_dividers(soup)

    # 5. 通用排版规则
    generic_pass(soup, stats)

    # 6. 清理 class / 标记 / 事件属性
    for el in soup.find_all(True):
        for attr in ("class", "data-wx", "data-wx-align", "onclick", "target", "rel"):
            el.attrs.pop(attr, None)

    # 7. 组装正文根节点（公众号粘贴只取这一个 section）
    root = soup.new_tag("section", id="wx-root")
    root["style"] = ROOT_STYLE
    if soup.body is None:
        body = soup.new_tag("body")
        soup.append(body)
    for child in list(soup.body.children):
        root.append(child.extract())
    soup.body.append(root)

    # 8. 头部：去掉原样式块，换成仅用于本地预览的样式（不在正文内，不会被粘贴）
    if soup.head is None:
        head = soup.new_tag("head")
        soup.html.insert(0, head) if soup.html else soup.append(head)
    for st in soup.head.find_all("style"):
        st.decompose()
    preview = soup.new_tag("style")
    preview.string = (
        "body{margin:0;background:#f2f3f4;}"
        "#wx-root{max-width:677px;margin:0 auto;padding:24px 16px;"
        "background:#fff;min-height:100vh;box-shadow:0 0 12px rgba(0,0,0,.08);}"
    )
    soup.head.append(preview)
    if not soup.head.find("meta", attrs={"charset": True}):
        meta = soup.new_tag("meta", charset="utf-8")
        soup.head.insert(0, meta)
    comment = NavigableString(
        " 微信公众号版：浏览器打开本文件预览（677px 手机宽度）。"
        "粘贴到公众号后台：页面内 Ctrl+A 全选 → Ctrl+C 复制 → 编辑器 Ctrl+V。"
        "正文全部样式已内联，仅复制 section#wx-root 即可。 "
    )
    soup.head.insert(0, comment)

    return soup, root, stats


def copy_to_clipboard(fragment_html):
    """以 CF_HTML 富文本格式写入 Windows 剪贴板，可直接粘贴进公众号编辑器。"""
    if sys.platform != "win32":
        print("  [提示] --clipboard 仅支持 Windows。")
        return False
    frag = fragment_html.encode("utf-8")
    head = (
        "Version:0.9\r\n"
        "StartHTML:{start_html:010d}\r\n"
        "EndHTML:{end_html:010d}\r\n"
        "StartFragment:{start_frag:010d}\r\n"
        "EndFragment:{end_frag:010d}\r\n"
    )
    prefix = b"<html><body>\r\n<!--StartFragment-->"
    suffix = b"<!--EndFragment--></body></html>"
    dummy = head.format(start_html=0, end_html=0, start_frag=0, end_frag=0).encode("ascii")
    start_html = len(dummy)
    start_frag = start_html + len(prefix)
    end_frag = start_frag + len(frag)
    end_html = end_frag + len(suffix)
    header = head.format(start_html=start_html, end_html=end_html,
                         start_frag=start_frag, end_frag=end_frag).encode("ascii")
    payload = header + prefix + frag + suffix
    tmp = Path(tempfile.gettempdir()) / "wx_clipboard_payload.html"
    tmp.write_bytes(payload)
    ps = (
        f"$h=[IO.File]::ReadAllText('{tmp}',[Text.Encoding]::UTF8);"
        "Add-Type -AssemblyName System.Windows.Forms;"
        "[Windows.Forms.Clipboard]::SetText($h,[Windows.Forms.TextDataFormat]::Html)"
    )
    try:
        r = subprocess.run(["powershell", "-STA", "-NoProfile", "-Command", ps],
                           capture_output=True, timeout=60)
        return r.returncode == 0
    except (subprocess.TimeoutExpired, OSError):
        return False


def default_input():
    for d in (HERE, HERE.parent):
        cands = [p for p in d.glob("*.html")
                 if "微信公众号版" not in p.name and "正文片段" not in p.name]
        if cands:
            return max(cands, key=lambda p: p.stat().st_mtime)
    return None


def main():
    ap = argparse.ArgumentParser(description="研究报告 HTML → 微信公众号手机版适配")
    ap.add_argument("input", nargs="?", help="源 HTML 文件路径（缺省自动找最近的报告）")
    ap.add_argument("-o", "--output", help="输出文件路径（缺省：脚本目录/原名_微信公众号版.html）")
    ap.add_argument("--fragment", action="store_true", help="额外输出纯正文片段文件")
    ap.add_argument("--clipboard", action="store_true", help="把正文以富文本写入剪贴板")
    ap.add_argument("--images-dir", help="SVG 渲染为外置 PNG 的目录（缺省内嵌 base64）")
    ap.add_argument("--no-images", action="store_true", help="不渲染 SVG，原样保留")
    args = ap.parse_args()

    src = Path(args.input) if args.input else default_input()
    if not src or not src.is_file():
        sys.exit("未找到源 HTML 文件，请显式传入路径。")
    src = src.resolve()
    out = Path(args.output) if args.output else HERE / f"{src.stem}_微信公众号版.html"
    out = out.resolve()
    images_dir = Path(args.images_dir).resolve() if args.images_dir else None
    if images_dir:
        images_dir.mkdir(parents=True, exist_ok=True)

    workdir = HERE / ".wechat_tmp"
    workdir.mkdir(exist_ok=True)
    try:
        html_text = src.read_text(encoding="utf-8")
        soup, root, stats = convert(html_text, workdir, images_dir, args.no_images)
        out.write_text(str(soup), encoding="utf-8")
        fragment = str(root)
        frag_path = None
        if args.fragment:
            frag_path = out.with_name(out.stem.replace("_微信公众号版", "") + "_正文片段.html")
            frag_path.write_text(fragment, encoding="utf-8")
        clip_ok = copy_to_clipboard(fragment) if args.clipboard else None
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    size_kb = out.stat().st_size / 1024
    print("=" * 60)
    print("转换完成 ✔")
    print(f"  源文件    ：{src}")
    print(f"  输出文件  ：{out}（{size_kb:.0f} KB）")
    if frag_path:
        print(f"  正文片段  ：{frag_path}")
    print(f"  章节 {stats['sections']} 个 / 卡片 {stats['cards']} 个 / "
          f"数据表格 {stats['tables']} 张 / 指标表 {stats['metric_tables']} 张")
    print(f"  SVG 图表  ：渲染为 PNG {stats['svg_rendered']} 个，保留 {stats['svg_kept']} 个")
    print(f"  外部链接  ：{stats['links']} 个（已保留文字与样式）")
    if clip_ok is True:
        print("  剪贴板    ：正文已写入，可直接在公众号编辑器 Ctrl+V 粘贴")
    elif clip_ok is False:
        print("  剪贴板    ：写入失败，请改用浏览器打开预览文件后全选复制")
    print("-" * 60)
    print("使用提示：")
    print("  1. 浏览器打开输出文件即为 677px 手机宽度预览；")
    print("     页面内 Ctrl+A → Ctrl+C → 公众号后台编辑器 Ctrl+V。")
    print("  2. 公众号正文外链不可直接跳转，重要来源建议放入『阅读原文』。")
    print("  3. 图片已内嵌(base64)，粘贴后由公众号编辑器自动转存为素材。")
    print("=" * 60)


if __name__ == "__main__":
    main()
