// @ts-nocheck
// changed after the export: a new ring is signed twice
// GENERATED from Rings Curve Desk Search.dc.html (the design export). Do not edit by hand:
// export the design again and port it. Logic class below is the export's, verbatim.
"use client";
import React from "react";
import { DCLogic, css, hostStyle } from "./dc";
import "./RingsCurveDeskSearch.css";
import RingsCurveDeskFeePort from "./RingsCurveDeskFee";

// Icons based on Lucide (lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
class Component extends DCLogic {
  state = { w: 1440, q: null, qb: null, sel: null, said: '', copied: null, retrying: false, vh: 0, vt: 0 };
  lay = React.createRef(); win = React.createRef(); find = React.createRef(); own = React.createRef(); rls = React.createRef(); lst = React.createRef(); sent = { q: [], qb: [] };
  static DEF = (() => {
    const AB = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', mint = tk => { let a = tk.replace(/[^1-9A-HJ-NP-Za-km-z]/g, ''), h = 7; for (const ch of tk) h = (h * 31 + ch.charCodeAt(0)) % 9973; while (a.length < 44) { h = (h * 73 + 41) % 9973; a += AB[h % 58]; } return a; };
    const tip = (fee, to, open) => (open ? 'Opening fee ' + open + ' now, the extra above ' + fee + ' to Rings. ' : '') + 'Each trade pays ' + fee + (to ? ': 0.8% to Rings, 0.7% to its ' + (to === 'holders' ? 'stakers' : 'creator') + '.' : ': all of it to Rings.');
    const pic = img => (img ? 'assets/launch/tk-' + img + '.png' : null);
    // ticker, name, picture, market cap, how far, 24 h volume, trades, age, last trade, rewards, opening fee: the board's own sample coins
    // Most sample coins run in SOL; Moth and Pith are USDC pairs.
    const QS = { tk: 'SOL', img: 'assets/launch/q-sol.png', pair: false }, QU = { tk: 'USDC', img: 'assets/launch/q-usdc.png', pair: true }, PAIRS = ['MOTH', 'PITH'];
    const T = ([tk, name, img, mcap, pct, vol, trades, age, last, rw, open]) => { const to = { s: 'holders', c: 'creator' }[rw] || '', fee = to ? '1.5%' : '0.8%', m = mint(tk); return { mint: m, href: '/token/' + m, tk: '$' + tk, name, img: pic(img), mcap, mcapUsd: null, pct, phase: pct === 100 ? 'pool' : 'curve', vol, trades, age, last, openingFee: open || null, quote: PAIRS.includes(tk) ? QU : QS,
      feeProps: { size: 'row', fee: open || fee, opening: !!open, feeAfter: open ? fee : '', ringsPart: '0.8%', rewardsPart: to ? '0.7%' : '', rewardsTo: to, tip: tip(fee, to, open) } }; };
    return {
      open: true, query: '', state: 'live', sort: 'vol', title: 'Most traded today', count: null, more: '', empty: null, quickBuy: '0.1', quick: { mint: null, state: 'idle', text: '' }, ringState: 'ready', ringHref: '/ring',
      chips: [{ key: 'new', label: 'New', on: false }, { key: 'half', label: 'Past halfway', on: false }, { key: 'pool', label: 'Migrated', on: false }, { key: 'stakers', label: 'Stakers earn', on: false }, { key: 'creator', label: 'Creator earns', on: false }],
      sorts: [{ id: 'vol', label: 'Volume' }, { id: 'new', label: 'Newest' }, { id: 'cap', label: 'Market cap' }, { id: 'far', label: 'Furthest' }],
      recent: [['MOTH', 'moth'], ['BRINE', 'brine'], ['WREN', 'wren'], ['VESPER', 0]].map(([tk, img]) => ({ mint: mint(tk), href: '/token/' + mint(tk), tk: '$' + tk, img: pic(img) })),
      rows: [
        ['BRINE', 'Brine', 'brine', '$179K', 100, '$13.4K', 7731, '5d ago', '8s ago', 's', null], ['QUILL', 'Quill', 'quill', '$122K', 100, '$10.3K', 5220, '4d ago', '18s ago', 'c', null], ['KILN', 'Kiln', 0, '$88.4K', 100, '$8.4K', 4118, '2d ago', '40s ago', 's', null],
        ['GLINT', 'Glint', 'glint', '$56.6K', 93.12, '$6K', 1904, '2d ago', '12s ago', 's', null], ['Kelp', 'Kelp Forest', 0, '$52.6K', 85.7, '$4.9K', 1655, '1d ago', '26s ago', '', null], ['moss', 'Moss', 0, '$80.9K', 100, '$4.6K', 2874, '2d ago', '55s ago', '', null],
        ['SLATE', 'Slate', 'slate', '$48.2K', 78, '$3.5K', 1377, '1d ago', '3m ago', '', null], ['MOTH', 'Moth', 'moth', '$33.4K', 51.6, '$2.8K', 1022, '2d ago', '14s ago', 's', null], ['cCAT', 'Copper Cat', 'tallow', '$20.6K', 29.2, '$983', 488, '4h ago', '31s ago', 'c', null],
        ['PITH', 'Pith', 0, '$4.9K', 1.1, '$202', 23, '6m ago', '20s ago', 's', '24.5%'], ['FERN', 'Fern and Field Seed Exchange', 'fern', '$8.8K', 8.2, '$173', 57, '40m ago', '6m ago', 'c', null], ['WREN', 'Wren', 'wren', '$4.4K', 0, '$87', 3, '1m ago', '40s ago', '', '36.8%']].map(T)
    };
  })();
  // The chips' and the sorts' little drawings: [shapes, stroke width, view box, colour].
  static DRAW = {
    new: [['M7 20h10', 'M10 20c5.5-2.5.8-6.4 3-10', 'M9.5 9.4c1.1.8 1.8 2.2 2.3 3.7-2 .4-3.5.4-4.8-.3-1.2-.6-2.3-1.9-3-4.2 2.8-.5 4.4 0 5.5.8z', 'M14.1 6a7 7 0 0 0-1.1 4c1.9-.1 3.3-.6 4.3-1.4 1-1 1.6-2.3 1.7-4.6-2.7.1-4 1-4.9 2z']],
    half: [['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', '=M12 3a9 9 0 0 1 0 18z']], pool: [['M12 22a7 7 0 0 0 7-7c0-2-1-3.9-3-5.5s-3.5-4-4-6.5c-.5 2.5-2 4.9-4 6.5C6 11.1 5 13 5 15a7 7 0 0 0 7 7z']],
    stakers: [['M22 8.5a6.5 6.5 0 1 0-13 0 6.5 6.5 0 0 0 13 0z', 'M15.5 7v3', 'M14.78 17.17A6.5 6.5 0 1 1 6.83 9.22'], 2, '1 1 22 22', 'var(--up)'],
    creator: [['M6 12.65c0-.457-.316-.844-.727-1.041A4 4 0 0 1 7.52 4.034a1.53 1.53 0 0 0 1.367-.547 4 4 0 0 1 6.225 0 1.53 1.53 0 0 0 1.367.547 4 4 0 0 1 2.248 7.575c-.411.197-.727.584-.727 1.04V19a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2z', 'M6 16h12'], 1.8, '2 2 20 20', 'var(--bone)'],
    sort_match: [['M22 12a10 10 0 1 0-20 0 10 10 0 0 0 20 0z', 'M18 12a6 6 0 1 0-12 0 6 6 0 0 0 12 0z', 'M14 12a2 2 0 1 0-4 0 2 2 0 0 0 4 0z']], sort_vol: [['M3 3v16a2 2 0 0 0 2 2h16', 'M18 17V9', 'M13 17V5', 'M8 17v-3']], sort_new: [['M22 12a10 10 0 1 0-20 0 10 10 0 0 0 20 0z', 'M12 6v6l4 2']],
    sort_cap: [['M22 12a10 10 0 1 0-20 0 10 10 0 0 0 20 0z', 'M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8', 'M12 18V6']], sort_far: [['M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528']]
  };
  static draw(k, size) {
    const d = Component.DRAW[k]; if (!d) return null;
    const e = React.createElement;
    return e('svg', { viewBox: d[2] || '0 0 24 24', 'aria-hidden': true, focusable: 'false', style: { flex: 'none', display: 'block', width: size, height: size, fill: 'none', stroke: d[3] || 'currentColor', strokeWidth: d[1] || 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' } },
      d[0].map((x, i) => (x[0] === '=' ? e('path', { key: i, d: x.slice(1), style: { fill: 'currentColor' } }) : e('path', { key: i, d: x }))));
  }
  // A braided ring: two strands that cross each other all the way round. The first pct of it is ember, the rest grey. Drawn once for each figure, then reused.
  static strand(c, R, a, n, from, to, sign) {
    let d = ''; const steps = Math.max(2, Math.ceil((to - from) * R / 2));
    for (let i = 0; i <= steps; i++) { const t = from + (to - from) * i / steps, r = R + sign * a * Math.sin(n * t); d += (i ? 'L' : 'M') + (c + r * Math.sin(t)).toFixed(2) + ' ' + (c - r * Math.cos(t)).toFixed(2); }
    return d;
  }
  static BR = {};
  static braid(pct, size, a, n, sw, gap) {
    const id = [pct, size, a, n, sw, gap].join(), K = Component.BR; if (K[id]) return K[id];
    const e = React.createElement, c = size / 2, R = c - a - sw / 2 - 0.3, T = Math.PI * 2, g = gap || 0, at = g / 2 + (T - g) * Math.max(0, Math.min(100, pct)) / 100, end = T - g / 2;
    const P = (k, from, to, sign, stroke) => to - from > 0.01 ? e('path', { key: k, d: Component.strand(c, R, a, n, from, to, sign), style: { fill: 'none', stroke, strokeWidth: sw, strokeLinecap: 'round' } }) : null;
    return (K[id] = e('svg', { viewBox: '0 0 ' + size + ' ' + size, 'aria-hidden': true, focusable: 'false', style: { position: 'absolute', left: 0, top: 0, width: '100%', height: '100%', display: 'block', overflow: 'visible' } }, [
      P('a', at, end, 1, '#4D4A46'), P('b', at, end, -1, '#4D4A46'), P('c', g / 2, at, -1, '#B5361F'), P('d', g / 2, at, 1, '#FF5A3C')]));
  }
  v(k) { const x = this.props[k]; return x === undefined ? Component.DEF[k] : x; }
  call(k, ...a) { const f = this.props[k]; if (typeof f === 'function') f(...a); }
  list(k) { const x = this.v(k); return Array.isArray(x) ? x : []; }
  isOpen() { return !!this.v('open'); }
  ui() { const s = this.v('state'); return ['live', 'loading', 'stale', 'error'].includes(s) ? s : 'live'; }
  rs() { const s = this.v('ringState'); return ['locked', 'opening', 'empty', 'ready'].includes(s) ? s : 'locked'; }
  quick() { const q = this.v('quick'); return q && typeof q === 'object' ? q : { mint: null, state: 'idle', text: '' }; }
  text(key, prop) { const s = this.state[key], p = this.v(prop); return s !== null ? s : p == null ? '' : String(p); }
  amount() { const t = this.text('qb', 'quickBuy'), n = parseFloat(t); return { text: t, ok: /^\d*\.?\d*$/.test(t.trim()) && isFinite(n) && n > 0 }; }
  pending() { const q = this.quick(); return q.mint != null && (q.state === 'proving' || q.state === 'sending'); }
  rows() { const ui = this.ui(); return ui === 'loading' || ui === 'error' ? [] : this.list('rows'); }
  // The highlighted row: the one the arrows chose, else the first one as soon as something is typed.
  at() { const rs = this.rows(), i = this.state.sel ? rs.findIndex(r => r.mint === this.state.sel) : -1; return i >= 0 ? i : rs.length && this.text('q', 'query').trim() ? 0 : -1; }

  componentDidMount() {
    this.live = true; this._open = false;
    this.onResize = () => { if (innerWidth !== this.state.w) this.setState({ w: innerWidth }); this.onView(); };
    // A phone's keyboard covers the page instead of shrinking it: the window then takes what is left above it.
    this.onView = () => { const v = window.visualViewport, up = !!v && this.isOpen() && innerWidth < 720 && v.scale < 1.02 && innerHeight - v.height > 120, vh = up ? Math.round(v.height) : 0, vt = up ? Math.round(v.offsetTop) : 0; if (vh !== this.state.vh || vt !== this.state.vt) this.setState({ vh, vt }); };
    this.onKey = e => this.key(e);
    this.onKeyUp = e => { if (this.isOpen() && (e.key === ' ' || e.key === 'Enter') && this.isBuy(e.target)) e.preventDefault(); };
    this.onWheel = e => { if (!e.ctrlKey && !this.scrolls(e.target, -e.deltaX, -e.deltaY)) e.preventDefault(); };
    this.onTouch = e => { const t = e.touches[0]; this._t = t && e.touches.length === 1 ? [t.clientX, t.clientY] : null; };
    this.onDrag = e => { const t = e.touches[0], s = this._t; if (s && t && e.touches.length === 1 && e.cancelable && !this.scrolls(e.target, t.clientX - s[0], t.clientY - s[1])) e.preventDefault(); };
    this.onScroll = () => { const y = this._y; if (y && this.state.w >= 720 && location.href === y[2] && (scrollX !== y[0] || scrollY !== y[1])) scrollTo(y[0], y[1]); };
    addEventListener('resize', this.onResize); addEventListener('keydown', this.onKey, true); addEventListener('keyup', this.onKeyUp, true); addEventListener('scroll', this.onScroll);
    if (window.visualViewport) { visualViewport.addEventListener('resize', this.onView); visualViewport.addEventListener('scroll', this.onView); }
    this.onResize(); this.after();
  }
  componentWillUnmount() {
    this.live = false; clearTimeout(this._cp); this.hold(null); this.leave();
    removeEventListener('resize', this.onResize); removeEventListener('keydown', this.onKey, true); removeEventListener('keyup', this.onKeyUp, true); removeEventListener('scroll', this.onScroll);
    if (window.visualViewport) { visualViewport.removeEventListener('resize', this.onView); visualViewport.removeEventListener('scroll', this.onView); }
  }
  componentDidUpdate(pp) {
    const n = {};
    [['q', 'query'], ['qb', 'quickBuy']].forEach(([k, p]) => {
      const now = this.props[p], sent = this.sent[k]; if (pp[p] === now || this.state[k] === null) return;
      const i = sent.lastIndexOf(now); // an earlier keystroke coming back late never undoes a later one
      if (i >= 0 && i < sent.length - 1) sent.splice(0, i + 1); else { sent.length = 0; n[k] = null; }
    });
    if (pp.state !== this.props.state && this.state.retrying) n.retrying = false;
    if (Object.keys(n).length) this.setState(n);
    this.after();
  }
  after() {
    const open = this.isOpen() && !!this.win.current; this.hold(this.lay.current);
    if (open !== this._open) { this._open = open; if (open) this.enter(); else { this.leave(); this.sent = { q: [], qb: [] }; this.setState({ q: null, qb: null, sel: null, said: '', copied: null, retrying: false, vh: 0, vt: 0 }); } }
    const R = this.rls.current; if (R) { const a = Array.from(R.children), top = a[0] && a[0].offsetTop; a.forEach(x => { x.style.visibility = this.state.w >= 720 && x.offsetTop > top + 4 ? 'hidden' : ''; }); }
  }
  // Opening takes the cursor and remembers where it was; closing gives it back.
  enter() { this._back = document.activeElement; this._y = [scrollX, scrollY, location.href]; this.toField(true); this.onView(); }
  leave() { const b = this._back; this._back = null; this._y = null; if (b && b !== document.body && b.isConnected && b.focus) b.focus({ preventScroll: true }); }
  toField(all) { const f = this.find.current; if (f) { f.focus({ preventScroll: true }); if (all) f.select(); } }
  // While the window is open the page behind it stays still: a wheel or a finger only moves what can scroll inside the window.
  hold(L) {
    if (L === this._lay) return; const o = { passive: false };
    if (this._lay) { this._lay.removeEventListener('wheel', this.onWheel, o); this._lay.removeEventListener('touchstart', this.onTouch, o); this._lay.removeEventListener('touchmove', this.onDrag, o); }
    this._lay = L; if (L) { L.addEventListener('wheel', this.onWheel, o); L.addEventListener('touchstart', this.onTouch, o); L.addEventListener('touchmove', this.onDrag, o); }
  }
  scrolls(t, dx, dy) {
    for (let n = t; n && n !== this._lay; n = n.parentElement) {
      if (Math.abs(dx) > Math.abs(dy)) { if (n.scrollWidth > n.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return true; }
      else if (n === this.lst.current) return n.scrollHeight > n.clientHeight + 1 && (dy > 0 ? n.scrollTop > 0 : n.scrollTop < n.scrollHeight - n.clientHeight - 1);
    }
    return false;
  }

  // Keys. Closed, "/" asks to open. Open, the window hears every key before the page does and keeps it; only Ctrl, Alt and Cmd go through. No key ever buys.
  static typing(t) { return !!t && ((t.tagName === 'INPUT' && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test(t.type)) || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || !!t.isContentEditable); }
  isBuy(t) { return !!(t && t.closest && this.win.current && this.win.current.contains(t) && t.closest('[data-buy]')); }
  key(e) {
    const k = e.key, t = (e.composedPath && e.composedPath()[0]) || e.target, mod = e.ctrlKey || e.altKey || e.metaKey, W = this.win.current, C = Component;
    if (!this.isOpen() || !W) {
      if (k !== '/' || mod || e.repeat || e.defaultPrevented || e.isComposing || C.typing(t)) return;
      if (Array.from(document.querySelectorAll('[aria-modal="true"]')).some(m => !m.checkVisibility || m.checkVisibility())) return;
      e.preventDefault(); this.call('onOpen'); return;
    }
    const other = t && t.closest && t.closest('[aria-modal="true"]');
    if (mod || (other && other !== W)) return;
    e.stopImmediatePropagation(); if (e.isComposing || e.keyCode === 229) return;
    const inside = W.contains(t), typing = C.typing(t), L = this.lst.current, stop = () => e.preventDefault();
    if (k === 'Escape') { stop(); if (!e.repeat) this.call('onClose'); }
    else if (k === 'Tab') {
      const all = Array.from(W.querySelectorAll('a[href],button,input,select')).filter(x => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length && getComputedStyle(x).visibility !== 'hidden'), i = all.indexOf(t);
      if (!inside) { stop(); this.toField(); } else if (all.length && (e.shiftKey ? i === 0 : i === all.length - 1)) { stop(); all[e.shiftKey ? all.length - 1 : 0].focus(); }
    }
    else if (k === 'ArrowDown' || k === 'ArrowUp') { if (t && t.tagName === 'SELECT') return; stop(); if (t !== this.find.current) this.toField(); this.move(k === 'ArrowDown' ? 1 : -1); }
    else if (k === 'Enter') {
      const buy = this.isBuy(t); if (!buy && inside && t.closest('a,button,select')) { if (e.repeat) stop(); return; }
      stop(); if (e.repeat) return; if (t === this.own.current) return this.toField();
      const a = L && this.at() >= 0 && L.querySelector('[data-sel="true"] a[href]'); if (a) a.click();
    }
    else if (k === 'PageDown' || k === 'PageUp') { stop(); if (L) L.scrollTop += (k === 'PageDown' ? 0.9 : -0.9) * L.clientHeight; }
    else if (typing) return;
    else if (k === 'Home' || k === 'End') { stop(); if (L) L.scrollTop = k === 'Home' ? 0 : L.scrollHeight; }
    else if (k === ' ') { if (this.isBuy(t) || !(inside && t.closest('button'))) stop(); }
    else if (k === '/') { stop(); this.toField(true); }
    else if (k && k.length === 1) this.toField();
  }
  move(d) {
    const rs = this.rows(), i = this.at(); if (!rs.length) return;
    const n = i < 0 ? 0 : Math.max(0, Math.min(rs.length - 1, i + d));
    this.setState({ sel: rs[n].mint, said: Component.line(rs[n]) + ', ' + (n + 1) + ' of ' + rs.length }, () => { const L = this.lst.current, el = L && L.querySelector('[data-sel="true"]'); if (!el) return; if (n === 0) L.scrollTop = 0; else if (n === rs.length - 1) L.scrollTop = L.scrollHeight; else el.scrollIntoView({ block: 'nearest' }); });
  }
  // A new question starts at the top of its answers.
  fresh() { if (this.lst.current) this.lst.current.scrollTop = 0; this.setState({ sel: null, said: '' }); }
  setQ(v) { this.sent.q.push(v); this.setState({ q: v }); this.fresh(); this.call('onQuery', v); }
  // A plain press or Enter tells the app; a press that opens a new tab doesn't. The link itself does the going.
  pick(mint) { return e => { if (!e.defaultPrevented && !e.button && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) this.call('onPick', mint); }; }

  // The coin its curve runs in: a small logo badge on the picture, and for a pair coin a chip.
  static quote(q) { const o = q && typeof q === 'object' ? q : null, tk = o && o.tk != null ? String(o.tk) : '', im = o && o.img ? String(o.img) : ''; return { hasQ: !!o, qCss: im ? 'url("' + im.replace(/"/g, '%22').replace(/;/g, '%3B') + '")' : 'none', qMono: im ? '' : tk.slice(0, 1).toUpperCase(), qTitle: 'Runs in ' + tk, qPair: !!o && o.pair === true, qTk: tk, qChip: 'Its curve runs in ' + tk + '. You still pay and get SOL.' }; }
  static pic(img, tk, name) { return { hasImg: !!img, noImg: !img, imgCss: img ? 'url("' + String(img).replace(/"/g, '%22').replace(/;/g, '%3B') + '")' : 'none', mono: String(tk || name || '?').replace(/^\$/, '').slice(0, 2).toUpperCase() }; }
  static far(r) { return r.phase === 'pool' ? 100 : Math.max(0, Math.min(100, Math.round(Number(r.pct) || 0))); }
  static line(r) { const name = r.name || r.tk || '', tk = r.tk || ''; return name + (tk && tk !== name ? ' ' + tk : '') + ', market cap ' + (r.mcap || '—') + ', ' + (r.phase === 'pool' ? 'migrated' : Component.far(r) + '% to its pool') + (r.age ? ', made ' + r.age : ''); }
  rowVals(r, x) {
    const pool = r.phase === 'pool', pct = Component.far(r), mint = r.mint || '', copied = !!mint && this.state.copied === mint, name = r.name || r.tk || '', tk = r.tk || '';
    const mine = x.quick.mint != null && x.quick.mint === mint, qs = mine ? x.quick.state : 'idle', ready = x.rs === 'ready', busy = ready && (qs === 'proving' || qs === 'sending'), done = ready && qs === 'done', failed = ready && qs === 'failed', trades = Number(r.trades) || 0;
    const qText = (mine && x.quick.text) || { proving: 'Proving…', sending: 'Sending…', done: 'Bought', failed: 'Refused. Try again' }[qs] || '', stop = e => { if (e) { e.preventDefault && e.preventDefault(); e.stopPropagation && e.stopPropagation(); } };
    const sel = x.sel === mint && !!mint, fee = r.openingFee;
    return {
      mint, href: r.href || '#', name, tk, hasTk: !!tk && tk !== name, mcap: r.mcap || '—', mcapUsd: r.mcapUsd, hasUsd: !!r.mcapUsd, sel: String(sel), cur: sel ? 'true' : undefined, feeProps: r.feeProps && typeof r.feeProps === 'object' ? r.feeProps : { rewardsPart: '', rewardsTo: '', tip: '' }, ...Component.pic(r.img, tk, name), ...Component.quote(r.quote),
      go: this.pick(mint), focus: () => { if (mint && this.state.sel !== mint) this.setState({ sel: mint, said: '' }); },
      braid: Component.braid(pct, 50, 2.1, 11, 1.3), ringAria: (pool ? 'Migrated' : pct + '% of the way to its pool') + (r.quote && typeof r.quote === 'object' && r.quote.tk != null ? ', runs in ' + r.quote.tk : ''), onCurve: !pool, inPool: pool, poolS: String(pool), pctL: pct + '%', vol: r.vol || '—', tradesL: trades.toLocaleString('en-US'), tradesWord: trades === 1 ? 'trade' : 'trades',
      hasLast: !!r.last, lastL: r.last || 'no trades yet', dot: r.last && /^\d+s\b/.test(String(r.last)) && !x.stale ? 'var(--up)' : 'var(--grey-3)', age: r.age || '—', showAge: !(this.state.w < 345 && String(r.mcap || '').length + (pool ? 3 : 0) > 9), ageTitle: r.age ? 'Made ' + r.age : undefined,
      copied, notCopied: !copied, copyFg: copied ? 'var(--up)' : undefined, copyAria: copied ? 'Address copied' : 'Copy address of ' + name, copyTitle: copied ? 'Copied' : mint,
      copy: e => { stop(e); this.call('onCopy', mint); this.setState({ copied: mint }); clearTimeout(this._cp); this._cp = setTimeout(() => this.live && this.setState({ copied: null }), 1400); },
      showBuy: ready && !busy && !done && !failed, showBusy: busy, showDone: done, showFailed: failed, okAmt: x.ok, noAmt: !x.ok, hasFee: x.ok && !!fee, openingFee: fee, buyDisabled: !x.ok || x.pending,
      buyAria: x.ok ? 'Quick buy ' + name + ' for ' + x.amt + ' SOL from your ring' + (fee ? ', with a ' + fee + ' opening fee' : '') : 'Set a quick buy amount first', qText, failAria: 'Quick buy of ' + name + ' failed: ' + qText + '. Try again',
      buy: e => { stop(e); if (x.ok && !x.pending) this.call('onQuickBuy', mint); }, showGateBtn: x.rs === 'locked' || x.rs === 'opening', showGateLink: x.rs === 'empty', aria: Component.line(r)
    };
  }

  renderVals() {
    const open = this.isOpen(); if (!open) return { isOpen: false };
    const s = this.state, tabbed = s.w < 720, slim = s.w < 375, ui = this.ui(), rs = this.rs(), am = this.amount(), q = this.text('q', 'query'), rows = this.rows(), at = this.at(), stale = ui === 'stale', loading = ui === 'loading', error = ui === 'error', empty = this.v('empty'), count = this.v('count'), title = this.v('title') || '', more = this.v('more') || '', sort = this.v('sort');
    const x = { quick: this.quick(), rs, stale, ok: am.ok, amt: am.text.trim(), pending: rs === 'ready' && this.pending(), sel: at >= 0 ? rows[at].mint : null }, isEmpty = !loading && !error && !rows.length && !!empty && typeof empty === 'object';
    const fees = k => k === 'stakers' || k === 'creator', chips = this.list('chips'), recent = this.list('recent'), sorts = this.list('sorts'), n = typeof count === 'number' ? count : rows.length, amt = am.text.trim(), room = slim ? 4 : tabbed ? 7 : 11; // how many figures the buy button holds: an amount is never cut
    const sortBy = id => { this.fresh(); this.call('onSort', id); };
    return {
      isOpen: true, lay: this.lay, win: this.win, find: this.find, own: this.own, rls: this.rls, lst: this.lst, wide: !tabbed, tabbed, vh: s.vh ? s.vh + 'px' : '100dvh', vt: s.vt + 'px',
      // A press on the dark layer closes; one that began inside the window and ended outside doesn't. A button pressed with the mouse leaves the cursor in the field.
      down: e => { this._dn = e.target === this.lay.current; if (!e.button && e.target.closest && e.target.closest('button')) e.preventDefault(); }, press: e => { if (e.target === this.lay.current && this._dn) this.call('onClose'); this._dn = false; }, close: () => this.call('onClose'),
      hasChips: chips.length > 0, chips: chips.map((c, i) => ({ label: c.label, on: String(!!c.on), sep: i > 0 && fees(c.key) !== fees(chips[i - 1].key), icon: Component.draw(c.key, 13), go: () => { this.fresh(); this.call('onChip', c.key); } })),
      q, hasQ: q.length > 0, onQ: e => this.setQ(e.target.value), clearQ: () => { this.setQ(''); this.toField(); }, inFs: tabbed ? '16px' : '22px', ph: s.w < 350 ? 'Name, ticker or address' : 'Search by name, ticker or address',
      hasRecent: recent.length > 0 && !q.trim(), recent: recent.map(o => ({ href: o.href || '#', tk: o.tk || '', go: this.pick(o.mint), ...Component.pic(o.img, o.tk) })), clearRecent: () => { this.toField(); this.call('onClearRecent'); },
      showHead: !error && (!!title || count != null || stale || sorts.length > 0), title, hasTitle: !!title, hasCount: count != null && count !== '', countL: typeof count === 'number' ? count.toLocaleString('en-US') : count, isStale: stale,
      sortsWide: !tabbed && sorts.length > 0, sortsPhone: tabbed && sorts.length > 0, sort: sort == null ? '' : sort, onSort: e => sortBy(e.target.value), sorts: sorts.map(o => ({ id: o.id, label: o.label, sel: o.id === sort, on: String(o.id === sort), icon: Component.draw('sort_' + o.id, 15), go: () => sortBy(o.id) })),
      isLoading: loading, skeleton: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], isError: error, retrying: s.retrying, retryingS: String(s.retrying), retryLabel: s.retrying ? 'Retrying…' : 'Retry', retry: () => { if (this.state.retrying) return; this.setState({ retrying: true }); this.call('onRetry'); },
      isEmpty, emptyTitle: isEmpty ? empty.title : '', emptyText: isEmpty ? empty.text : '', hasET: isEmpty && !!empty.title, hasEP: isEmpty && !!empty.text, canClear: isEmpty && chips.some(c => c.on), clearChips: () => { this.toField(); this.fresh(); this.call('onClearChips'); },
      isLive: rows.length > 0, rows: rows.map(r => this.rowVals(r, x)), hasMore: !!more, more, numFg: stale ? 'var(--grey)' : 'var(--bone)', buyAmt: amt + (amt.length + 4 > room ? '' : ' SOL'), amtFs: amt.length > room ? '10px' : '13px',
      openRing: () => { if (rs === 'locked') this.call('onOpenRing'); }, gateLabel: rs === 'opening' ? 'Opening…' : 'Open your ring', gateDisabled: rs === 'opening', gateTitle: 'Open your ring to buy: your wallet signs one message, twice for a new ring. Sign only on rings.run.', ringHref: this.v('ringHref') || '#',
      qb: am.text, ownFs: tabbed ? '16px' : '13px', qbW: Math.max(5, Math.min(10, am.text.length + 1)) + 'ch', onQb: e => { const v = e.target.value.replace(',', '.'); if (!/^\d*\.?\d*$/.test(v)) return; this.sent.qb.push(v); this.setState({ qb: v }); this.call('onQuickBuyAmount', v); },
      spoken: loading ? 'Loading coins' : error ? '' : isEmpty ? empty.title || 'No coins' : n.toLocaleString('en-US') + (n === 1 ? ' coin' : ' coins'), said: s.said
    };
  }
}

function template(v) {
  return (<>{"\n"}{"\n"}{v.isOpen ? (<><div ref={v.lay} className="ds-lay" onMouseDown={v.down} onClick={v.press} data-screen-label="Coin search">{"\n"}<div ref={v.win} className="ds-win" role="dialog" aria-modal="true" aria-label="Search coins" style={css(`--vh:${v.vh ?? ''}; --vt:${v.vt ?? ''};`)}>{"\n  "}{v.hasChips ? (<><div className="ds-chips" role="group" aria-label="Filters">{(v.chips ?? []).map((c, $index) => (<React.Fragment key={$index}>{c?.sep ? (<><span className="ds-sep" aria-hidden="true" /></>) : null}<button type="button" className="ds-chip" onClick={c?.go} aria-pressed={c?.on}>{c?.icon}{c?.label}</button></React.Fragment>))}</div></>) : null}{"\n  "}<div className="ds-top">{"\n    "}<label className="ds-fld" style={css("display:flex; margin:0; font-size:12px; line-height:1.4; letter-spacing:normal; text-transform:none; color:var(--grey); align-items:center; gap:12px;")}><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:18px; height:18px; fill:none; stroke:currentColor; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round; color:var(--grey);")}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg><input ref={v.find} className="ds-f" type="search" value={v.q} onChange={v.onQ} placeholder={v.ph} aria-label="Search coins by name, ticker or address" spellCheck="false" autoComplete="off" autoCorrect="off" autoCapitalize="none" enterKeyHint="go" style={css(`flex:1 1 auto; width:100%; min-width:0; height:100%; margin:0; padding:0; background:transparent; border:0; border-radius:0; outline:0; box-shadow:none; font-family:'IBM Plex Mono',monospace; font-variant-numeric:tabular-nums; font-size:${v.inFs ?? ''}; line-height:1.3; letter-spacing:normal; color:var(--bone); font-family:Archivo,sans-serif; text-transform:none;`)} /></label>{"\n    "}{v.hasQ ? (<><button type="button" className="ds-xs" onClick={v.clearQ} aria-label="Clear search" title="Clear"><span className="ds-ci"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:13px; height:13px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg></span></button></>) : null}{"\n    "}{v.wide ? (<><button type="button" className="ds-esc" onClick={v.close} aria-label="Close search" title="Close">{"Esc"}</button></>) : null}{"\n    "}{v.tabbed ? (<><button type="button" className="ds-xs" onClick={v.close} aria-label="Close search"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:20px; height:20px; fill:none; stroke:currentColor; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round;")}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg></button></>) : null}{"\n  "}</div>{"\n  "}{v.hasRecent ? (<><div className="ds-rec"><span className="ds-rt">{"Recent"}</span><div ref={v.rls} className="ds-rls" role="group" aria-label="Coins opened lately">{(v.recent ?? []).map((o, $index) => (<React.Fragment key={$index}><a className="ds-rl" href={o?.href} onClick={o?.go}><span className="ds-pic" aria-hidden="true">{o?.hasImg ? (<><span className="ds-im" style={css(`background-image:${o?.imgCss ?? ''};`)} /></>) : null}{o?.noImg ? (<><span className="ds-mo">{o?.mono}</span></>) : null}</span><span className="ds-ell">{o?.tk}</span></a></React.Fragment>))}</div><button type="button" className="ds-clr" onClick={v.clearRecent} aria-label="Clear recent coins">{"Clear"}</button></div></>) : null}{"\n  "}{v.showHead ? (<><div className="ds-hd">{v.hasTitle ? (<><h2 className="ds-h2 ds-ell">{v.title}</h2></>) : null}{v.hasCount ? (<><span className="ds-n">{v.countL}</span></>) : null}{v.isStale ? (<><span className="ds-stale" role="status"><span className="ds-pulse" aria-hidden="true" />{"Updating…"}</span></>) : null}{"\n    "}{v.sortsWide ? (<><div className="ds-sorts" role="group" aria-label="Sort by"><span className="ds-sby" aria-hidden="true">{"Sort by"}</span>{(v.sorts ?? []).map((o, $index) => (<React.Fragment key={$index}><button type="button" className="ds-so" onClick={o?.go} aria-pressed={o?.on} aria-label={o?.label} title={o?.label}><span className="ds-si">{o?.icon}</span>{o?.sel ? (<>{o?.label}</>) : null}</button></React.Fragment>))}</div></>) : null}{"\n    "}{v.sortsPhone ? (<><label className="ds-srt" style={css("display:flex; margin:0; font-size:12px; line-height:1.4; letter-spacing:normal; text-transform:none; color:var(--grey); position:relative; align-items:center; flex:none; margin-left:auto;")}><span className="ds-sr">{"Sort by"}</span><select className="ds-sel" value={v.sort} onChange={v.onSort}>{(v.sorts ?? []).map((o, $index) => (<React.Fragment key={$index}><option className="ds-op" value={o?.id}>{o?.label}</option></React.Fragment>))}</select><span className="ds-sd" aria-hidden="true"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:13px; height:13px; fill:none; stroke:currentColor; stroke-width:1.75; stroke-linecap:round; stroke-linejoin:round;")}><path d="m6 9 6 6 6-6" /></svg></span></label></>) : null}</div></>) : null}{"\n  "}<div ref={v.lst} className="ds-lst">{"\n    "}{v.isLoading ? (<><div className="ds-skl" aria-busy="true" aria-label="Loading coins">{(v.skeleton ?? []).map((k, $index) => (<React.Fragment key={$index}><div className="ds-sk"><span className="ds-s1" /><span className="ds-s2"><span className="ds-s3" /><span className="ds-s4" /></span><span className="ds-s6" /><span className="ds-s6" /><span className="ds-s5" /></div></React.Fragment>))}</div></>) : null}{"\n    "}{v.isError ? (<><div className="ds-big" role="alert"><h2 className="ds-bh">{"Couldn't load the coins"}</h2><p className="ds-bp">{"Rings didn't answer. Try again."}</p><button type="button" className="ds-btn" onClick={v.retry} disabled={v.retrying} aria-busy={v.retryingS}>{v.retryLabel}</button></div></>) : null}{"\n    "}{v.isEmpty ? (<><div className="ds-big">{v.hasET ? (<><h2 className="ds-bh">{v.emptyTitle}</h2></>) : null}{v.hasEP ? (<><p className="ds-bp">{v.emptyText}</p></>) : null}{v.canClear ? (<><button type="button" className="ds-btn" onClick={v.clearChips}>{"Clear filters"}</button></>) : null}</div></>) : null}{"\n    "}{v.isLive ? (<>{(v.rows ?? []).map((r, $index) => (<React.Fragment key={$index}><div className="ds-row" data-row={r?.mint} data-sel={r?.sel} data-in={r?.poolS}>{"\n      "}<a className="ds-hit" href={r?.href} onClick={r?.go} onFocus={r?.focus} aria-label={r?.aria} aria-current={r?.cur} title={r?.name} />{"\n      "}<span className="ds-ring" role="img" aria-label={r?.ringAria}>{r?.braid}{r?.hasImg ? (<><span className="ds-im" style={css(`background-image:${r?.imgCss ?? ''};`)} /></>) : null}{r?.noImg ? (<><span className="ds-mo">{r?.mono}</span></>) : null}{r?.hasQ ? (<><span className="ds-qtb" title={r?.qTitle} style={css(`background-image:${r?.qCss ?? ''};`)}>{r?.qMono}</span></>) : null}</span>{"\n      "}<div className="ds-mid">{"\n        "}<div className="ds-id"><span className="ds-nm ds-ell" title={r?.name}>{r?.name}</span>{r?.hasTk ? (<><span className="ds-tk">{r?.tk}</span></>) : null}<RingsCurveDeskFeePort {...{...(r?.feeProps ?? {})}}></RingsCurveDeskFeePort><button type="button" className="ds-cp" onClick={r?.copy} aria-label={r?.copyAria} title={r?.copyTitle} style={css(`color:${r?.copyFg ?? ''};`)}>{r?.notCopied ? (<><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:13px; height:13px; fill:none; stroke:currentColor; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round;")}><rect x="9" y="9" width="11" height="11" rx="1" /><path d="M5 15V5a1 1 0 0 1 1-1h9" /></svg></>) : null}{r?.copied ? (<><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:13px; height:13px; fill:none; stroke:currentColor; stroke-width:2.2; stroke-linecap:round; stroke-linejoin:round;")}><path d="m5 12 5 5 9-10" /></svg></>) : null}</button></div>{"\n        "}<div className="ds-m ds-l2">{r?.showAge ? (<><span className="ds-m ds-age" title={r?.ageTitle}>{r?.age}{r?.qPair ? (<><span className="ds-qtc" title={r?.qChip}><span className="ds-qtl" aria-hidden="true" style={css(`background-image:${r?.qCss ?? ''};`)}>{r?.qMono}</span>{r?.qTk}</span></>) : null}</span></>) : null}<div className="ds-m ds-meta">{v.tabbed ? (<><span className="ds-fact">{"Vol "}{r?.vol}</span></>) : null}<span className="ds-fact">{r?.tradesL}{" "}{r?.tradesWord}</span><span className="ds-fact"><span className="ds-dot" style={css(`background:${r?.dot ?? ''};`)} aria-hidden="true" />{r?.hasLast ? (<><span className="ds-lw">{"last "}</span></>) : null}{r?.lastL}</span></div></div>{"\n        "}{r?.showFailed ? (<><p className="ds-say">{r?.qText}</p></>) : null}{"\n      "}</div>{"\n      "}<div className="ds-m ds-mc">{v.wide ? (<><span className="ds-lbl">{"MC"}</span><span className="ds-cap" style={css(`color:${v.numFg ?? ''};`)}>{r?.mcap}</span>{r?.hasUsd ? (<><span className="ds-usd">{r?.mcapUsd}</span></>) : null}</>) : null}{v.tabbed ? (<><span className="ds-m ds-cw"><span className="ds-lbl">{"MC "}</span><span className="ds-cap" style={css(`color:${v.numFg ?? ''};`)}>{r?.mcap}</span>{r?.hasUsd ? (<><span className="ds-usd">{r?.mcapUsd}</span></>) : null}</span></>) : null}{r?.onCurve ? (<><span className="ds-m ds-far" title="Of the way to its pool">{r?.pctL}</span></>) : null}{r?.inPool ? (<><span className="ds-far" data-in="true">{"Migrated"}</span></>) : null}</div>{"\n      "}{v.wide ? (<><div className="ds-m ds-vl"><span className="ds-lbl">{"Vol"}</span><span className="ds-cap" style={css(`color:${v.numFg ?? ''};`)}>{r?.vol}</span><span className="ds-day">{"24h"}</span></div></>) : null}{"\n      "}<div className="ds-buy">{"\n        "}{r?.showBuy ? (<><button type="button" className="ds-qb ds-go" data-buy="1" tabIndex="-1" onClick={r?.buy} disabled={r?.buyDisabled} aria-label={r?.buyAria}>{r?.okAmt ? (<><span className="ds-amt" style={css(`font-size:${v.amtFs ?? ''};`)}><span className="ds-ico"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:11px; height:11px; fill:currentColor; stroke:none;")}><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></svg></span><span className="ds-at">{v.buyAmt}</span></span></>) : null}{r?.noAmt ? (<>{"Set amount"}</>) : null}{r?.hasFee ? (<><span className="ds-fee">{r?.openingFee}{" fee"}</span></>) : null}</button></>) : null}{"\n        "}{r?.showBusy ? (<><span className="ds-qb ds-busy" role="status"><span className="ds-spin" style={css("width:11px; height:11px;")} aria-hidden="true" /><span className="ds-qt">{r?.qText}</span></span></>) : null}{"\n        "}{r?.showDone ? (<><span className="ds-qb ds-done" role="status"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:13px; height:13px; fill:none; stroke:currentColor; stroke-width:2.4; stroke-linecap:round; stroke-linejoin:round;")}><path d="m5 12 5 5 9-10" /></svg><span className="ds-qt">{r?.qText}</span></span></>) : null}{"\n        "}{r?.showFailed ? (<><button type="button" className="ds-qb ds-bad" data-buy="1" tabIndex="-1" onClick={r?.buy} aria-label={r?.failAria} title={r?.qText}>{"Try again"}</button></>) : null}{"\n        "}{r?.showGateBtn ? (<><button type="button" className="ds-qb ds-gate" onClick={v.openRing} disabled={v.gateDisabled} title={v.gateTitle}>{v.gateLabel}</button></>) : null}{"\n        "}{r?.showGateLink ? (<><a href={v.ringHref} className="ds-qb ds-addl" title="Your ring has no SOL yet">{"Add SOL"}</a></>) : null}{"\n      "}</div>{"\n    "}</div></React.Fragment>))}{v.hasMore ? (<><p className="ds-more">{v.more}</p></>) : null}</>) : null}{"\n  "}</div>{"\n  "}<div className="ds-ft">{v.wide ? (<><div className="ds-keys"><span className="ds-sr">{"Keyboard:"}</span><span className="ds-k"><span className="ds-key"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:10px; height:10px; fill:none; stroke:currentColor; stroke-width:2.2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M12 19V5" /><path d="m6 11 6-6 6 6" /></svg><span className="ds-sr">{"Up"}</span></span><span className="ds-key"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:10px; height:10px; fill:none; stroke:currentColor; stroke-width:2.2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M12 5v14" /><path d="m18 13-6 6-6-6" /></svg><span className="ds-sr">{"Down"}</span></span>{"Move"}</span><span className="ds-k"><span className="ds-key">{"Enter"}</span>{"Open"}</span><span className="ds-k"><span className="ds-key">{"Esc"}</span>{"Close"}</span></div></>) : null}{"\n    "}<label className="ds-own" style={css("display:flex; margin:0; font-size:12px; line-height:1.4; letter-spacing:normal; text-transform:none; color:var(--grey); align-items:center;")} title="Amount each quick-buy button spends from your ring"><span className="ds-ico"><svg viewBox="0 0 24 24" aria-hidden="true" style={css("flex:none; display:block; width:12px; height:12px; fill:currentColor; stroke:none;")}><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></svg></span><span className="ds-ot">{"Quick buy"}</span><span className="ds-num"><input ref={v.own} className="ds-f" type="text" inputMode="decimal" value={v.qb} onChange={v.onQb} aria-label="Quick buy amount in SOL" placeholder="0.1" spellCheck="false" autoComplete="off" style={css(`flex:1 1 auto; width:100%; min-width:0; height:100%; margin:0; padding:0; background:transparent; border:0; border-radius:0; outline:0; box-shadow:none; font-family:'IBM Plex Mono',monospace; font-variant-numeric:tabular-nums; font-size:${v.ownFs ?? ''}; line-height:1.3; letter-spacing:normal; color:var(--bone); flex:0 1 auto; width:${v.qbW ?? ''}; text-align:right; text-transform:none;`)} /><span className="ds-m">{"SOL"}</span></span></label></div>{"\n  "}<p className="ds-sr" role="status">{v.spoken}</p><p className="ds-sr" aria-live="polite">{v.said}</p>{"\n"}</div></div></>) : null}{"\n"}</>);
}
Component.template = template;

const DEFAULTS = {"open":true,"query":"","state":"live","sort":"vol","title":"Most traded today","more":"","quickBuy":"0.1","ringState":"ready","ringHref":"/ring"};
export default function RingsCurveDeskSearch(props) {
  return <Component {...DEFAULTS} {...props} />;
}

/** For wiring real data: subclass and override renderVals() (call super.renderVals() and replace sample values only). */
export { Component as RingsCurveDeskSearchDesign, DEFAULTS as RingsCurveDeskSearchDefaults, template as RingsCurveDeskSearchTemplate };
